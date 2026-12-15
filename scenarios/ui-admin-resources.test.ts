// The admin UI's resource pages in a browser, ported from the gateway, template, webhook route, OAuth2 app and access
// token tests of EmailEngine's pages-admin e2e spec and rewritten on roles and accessible names. Each resource is created
// on its form, found on its listing (the top bar search and its clear), opened, edited with the form prefilled, and
// deleted through its confirmation dialog, which names it and can be cancelled. Beside that: a gateway's well-known
// service fills the host; the open row menu is not covered by the next row; the template editor's fullscreen and copy and
// the detail page's tabs and test dialog; a new webhook route offered the event filter only, a script route made over the
// API with its test payload dialog, the event filter with its folder chips as the detail page describes it, and a route
// a narrowed token created over the API; an OAuth2 app's provider menu, base scope and tenant switches and its verify
// dialog; the token listing's copy, usage notes, deletion and pagination. The tests that need running workers need a
// license and skip without one.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Locator, Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const licensed = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the REST API';
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

// API responses, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let instance: Instance;
let browser: AdminBrowser;
let page: Page;

before(async () => {
    instance = await startInstance();
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

const textbox = (name: string) => page.getByRole('textbox', { name, exact: true });
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const bodyRows = () => page.getByRole('table').getByRole('rowgroup').nth(1).getByRole('row');
const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

/** Searches a listing from the top bar and waits for the results page */
async function search(listing: string, query: string): Promise<void> {
    await page.goto(listing);
    const box = page.getByRole('banner').getByRole('searchbox').or(page.getByRole('banner').getByRole('textbox')).first();
    await box.fill(query);
    await box.press('Enter');
    await page.waitForURL(url => url.pathname === listing && url.searchParams.get('query') === query);
}

/** Opens a row's actions menu and picks an entry */
async function rowAction(row: Locator, entry: string | RegExp): Promise<void> {
    await row.getByRole('button', { name: /actions/i }).click();
    await page.getByRole('menuitem', { name: entry }).click();
}

/** Deletes the resource a detail page shows, through its confirmation dialog, and waits for the listing */
async function deleteFromDetail(listing: string): Promise<void> {
    await page
        .getByRole('button', { name: /more actions|actions/i })
        .last()
        .click();
    await page.getByRole('menuitem', { name: /^Delete/ }).click();
    const dialog = page.getByRole('dialog').filter({ visible: true });
    await dialogOpened(dialog);
    await dialog.getByRole('button', { name: /^Delete/ }).click();
    await page.waitForURL(url => url.pathname === listing);
}

test('a gateway: the well-known service fills the host, and it is created, found, edited and deleted', { timeout: 60000 }, async () => {
    await page.goto('/admin/gateways/new');
    await textbox('Gateway ID').fill('conformance-gw');
    const name = page.getByRole('combobox', { name: 'Name', exact: true });
    await name.fill('gmail');
    await name.dispatchEvent('input');
    await page.waitForFunction(() => (document.querySelector<HTMLInputElement>('input[name="host"]') || { value: '' }).value === 'smtp.gmail.com');
    await name.fill('Conformance Gateway');
    await textbox('Hostname').fill('127.0.0.1');
    await page.getByRole('spinbutton', { name: 'Port' }).fill('2525');
    await button('Create gateway').click();
    await page.waitForURL(url => url.pathname === '/admin/gateways/gateway/conformance-gw');
    await page.getByRole('heading', { name: 'Conformance Gateway' }).waitFor();
    await page.getByText('Gateway ID').first().waitFor();

    await search('/admin/gateways', 'conformance-g');
    await page.getByText('Results for "conformance-g"').waitFor();
    await bodyRows().filter({ hasText: 'Conformance Gateway' }).waitFor();
    await page.goto('/admin/gateways?query=no-such-gateway');
    assert.equal(await bodyRows().filter({ hasText: 'Conformance Gateway' }).count(), 0);
    await page.getByRole('banner').getByRole('button', { name: /clear/i }).click();
    await page.waitForURL(url => url.pathname === '/admin/gateways' && !url.searchParams.has('query'));

    // the row menu opens the gateway, and its delete dialog names it and can be cancelled
    const row = bodyRows().filter({ hasText: 'Conformance Gateway' });
    await row.getByRole('button', { name: /actions/i }).click();
    assert.match((await page.getByRole('menuitem', { name: 'Open' }).getAttribute('href')) || '', /\/admin\/gateways\/gateway\/conformance-gw$/);
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = page.getByRole('dialog').filter({ hasText: 'Conformance Gateway' });
    await dialogOpened(dialog);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'hidden' });

    // edited with the form prefilled
    await page.goto('/admin/gateways/edit/conformance-gw');
    assert.equal(await page.getByRole('combobox', { name: 'Name', exact: true }).inputValue(), 'Conformance Gateway');
    assert.equal(await textbox('Hostname').inputValue(), '127.0.0.1');
    await page.getByRole('combobox', { name: 'Name', exact: true }).fill('Conformance Gateway Edited');
    await button('Save changes').click();
    await page.waitForURL(/\/admin\/gateways\/gateway\//);
    await page.getByRole('heading', { name: 'Conformance Gateway Edited' }).waitFor();

    await page.goto('/admin/gateways');
    await rowAction(bodyRows().filter({ hasText: 'Conformance Gateway Edited' }), 'Delete');
    const confirm = page.getByRole('dialog').filter({ hasText: 'Conformance Gateway Edited' });
    await dialogOpened(confirm);
    await confirm.getByRole('button', { name: /^Delete/ }).click();
    await page.waitForURL(url => url.pathname === '/admin/gateways');
    assert.equal(await bodyRows().filter({ hasText: 'Conformance Gateway Edited' }).count(), 0);
    assert.deepEqual(browser.takeErrors(), []);
});

test('an open row menu is drawn over the rows below it', { skip: licensed, timeout: 30000 }, async () => {
    for (const gateway of ['zorder-1', 'zorder-2']) {
        assert.equal((await instance.api('POST', '/v1/gateway', { gateway, name: gateway, host: '127.0.0.1', port: 2525 })).status, 200);
    }
    await page.goto('/admin/gateways');
    await bodyRows()
        .first()
        .getByRole('button', { name: /actions/i })
        .click();
    const last = page.getByRole('menuitem', { name: 'Delete' }).filter({ visible: true });
    await last.waitFor();
    // the entry is what a click at its centre reaches, not the next row's controls, once the menu has been placed
    await page.waitForFunction(
        item => {
            const box = item.getBoundingClientRect();
            const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            return !!top && (top === item || item.contains(top));
        },
        await last.elementHandle(),
        { timeout: 5000 }
    );
    await page.keyboard.press('Escape');
    for (const gateway of ['zorder-1', 'zorder-2']) {
        await instance.api('DELETE', `/v1/gateway/${gateway}`);
    }
    assert.deepEqual(browser.takeErrors(), []);
});

test(
    'a template: the editor goes fullscreen and copies, the detail page has tabs and a test dialog, and it is edited and deleted',
    { timeout: 90000 },
    async () => {
        await page.goto('/admin/templates/new');
        await textbox('Name').fill('Conformance Template');
        await textbox('Subject').fill('conformance subject');

        const editorBox = () =>
            page.evaluate(() => {
                const box = document.getElementById('editor-html')!.getBoundingClientRect();
                return { x: box.x, y: box.y, w: box.width, h: box.height, vw: innerWidth, vh: innerHeight };
            });
        const fullscreen = button('Toggle fullscreen: HTML content');
        await fullscreen.click();
        let box = await editorBox();
        assert.deepEqual([box.x, box.y, box.w, box.h], [0, 0, box.vw, box.vh], 'the editor fills the window');
        await page.keyboard.press('Escape');
        box = await editorBox();
        assert.ok(box.h < box.vh / 2, 'Escape brings it back');

        await page.locator('#editor-html').click();
        await page.keyboard.type('<p>conformance copy</p>');
        await page.getByRole('button', { name: 'Copy HTML content to clipboard' }).click();
        assert.match(await clipboard(), /conformance copy/);

        const tab = (name: string) => page.getByRole('tab', { name, exact: true });
        assert.equal(await tab('HTML').getAttribute('aria-selected'), 'true');
        await tab('Plain text').click();
        assert.equal(await tab('Plain text').getAttribute('aria-selected'), 'true');
        assert.equal(await page.getByRole('tabpanel', { name: 'Plain text' }).isVisible(), true);

        await button('Create template').click();
        await page.waitForURL(/\/admin\/templates\/template\//);
        const detail = new URL(page.url()).pathname;
        await page.getByRole('heading', { name: 'Conformance Template' }).waitFor();
        // the template id copies
        await page.getByRole('button', { name: /copy/i }).first().click();
        assert.match(await clipboard(), /^\S+$/);

        // the test dialog cannot send before an account and a recipient are given
        await button(/send test/i)
            .first()
            .click();
        const testDialog = page.getByRole('dialog').filter({ visible: true });
        await dialogOpened(testDialog);
        assert.equal(await testDialog.getByRole('button', { name: /send/i }).last().isDisabled(), true);
        await page.keyboard.press('Escape');
        await testDialog.waitFor({ state: 'hidden' });

        await search('/admin/templates', 'conformance  template');
        await bodyRows().filter({ hasText: 'Conformance Template' }).waitFor();

        await page.goto(`${detail}/edit`);
        assert.equal(await textbox('Name').inputValue(), 'Conformance Template');
        assert.equal(await textbox('Subject').inputValue(), 'conformance subject');
        await textbox('Name').fill('Conformance Template Edited');
        await button('Save changes').click();
        await page.waitForURL(url => url.pathname === detail);
        await page.getByRole('heading', { name: 'Conformance Template Edited' }).waitFor();
        await deleteFromDetail('/admin/templates');
        assert.equal(await bodyRows().filter({ hasText: 'Conformance Template Edited' }).count(), 0);
        assert.deepEqual(browser.takeErrors(), []);
    }
);

test('a new webhook route is only offered the event filter', { timeout: 60000 }, async () => {
    await page.goto('/admin/webhooks/new');
    await page.getByRole('group', { name: 'Events' }).waitFor();
    // scripts are deprecated: there is no choice of how the route picks events, and no script editor
    assert.equal(await page.getByRole('radio', { name: 'Scripts (deprecated)' }).count(), 0);
    assert.equal(await page.getByRole('radio', { name: 'Event filter' }).count(), 0);
    assert.equal(await button('Set test payload').count(), 0);
    assert.equal(await page.getByText('Scripts are deprecated and stop running after').count(), 0);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a webhook route in script mode: the test payload dialog, the detail tabs, edit and delete', { timeout: 60000 }, async () => {
    // a script route is made over the API with an unrestricted token: the form no longer starts one
    const created = await instance.api('POST', '/v1/webhookRoutes', {
        name: 'Conformance Script Route',
        targetUrl: 'https://example.com/conformance-webhook',
        content: { fn: 'return true;', map: 'return payload;' }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const detail = `/admin/webhooks/webhook/${(created.body as Json).id}`;

    await page.goto(detail);
    await page.getByRole('heading', { name: 'Conformance Script Route' }).waitFor();
    const tabs = page.getByRole('tab');
    assert.ok((await tabs.count()) >= 2, 'the scripts are shown in tabs');
    await tabs.nth(1).click();
    assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true');

    await search('/admin/webhooks', 'conformance-webhook');
    await bodyRows().filter({ hasText: 'Conformance Script Route' }).waitFor();

    // a route that has scripts keeps them on its form, with the test payload dialog
    await page.goto(`${detail}/edit`);
    assert.equal(await page.getByRole('radio', { name: 'Scripts (deprecated)' }).isChecked(), true);
    assert.equal(await page.getByRole('radio', { name: 'Event filter' }).isChecked(), false);
    assert.equal(await textbox('Name').inputValue(), 'Conformance Script Route');
    assert.equal(await textbox('Target URL').inputValue(), 'https://example.com/conformance-webhook');
    await button('Set test payload').click();
    const payload = page.getByRole('dialog').filter({ visible: true });
    await dialogOpened(payload);
    assert.ok((await payload.getByRole('combobox').first().locator('option').count()) > 1, 'sample payloads are offered');
    await page.keyboard.press('Escape');
    await payload.waitFor({ state: 'hidden' });
    await textbox('Name').fill('Conformance Script Route Edited');
    await button('Save changes').click();
    await page.waitForURL(url => url.pathname === detail);
    await page.getByRole('heading', { name: 'Conformance Script Route Edited' }).waitFor();
    // saved from the scripts tab, the scripts are kept
    const stored = await instance.api('GET', `/v1/webhookRoutes/webhookRoute/${(created.body as Json).id}`);
    assert.equal((stored.body as Json).content.fn, 'return true;');
    assert.equal((stored.body as Json).content.map, 'return payload;');
    await deleteFromDetail('/admin/webhooks');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a webhook route with the event filter is described on its detail page and prefilled on edit', { timeout: 60000 }, async () => {
    await page.goto('/admin/webhooks/new');
    await textbox('Name').fill('Conformance Filter Route');
    await textbox('Target URL').fill('https://example.com/conformance-filter');
    // no event chosen: refused on the form
    await button('Create webhook route').click();
    await page.waitForURL(url => url.pathname === '/admin/webhooks/new');
    const events = page.getByRole('group', { name: 'Events' });
    await events.getByRole('checkbox', { name: 'New email', exact: true }).check();
    await events.getByRole('button', { name: /^Messages 1 of \d+$/ }).waitFor();
    // folders are chips: a role taken from the suggestions, and a path left typed in the box, which saving takes
    const folders = page.getByRole('combobox', { name: 'Folders', exact: true });
    await folders.fill('sent');
    const suggested = page.getByRole('listbox').filter({ visible: true }).getByRole('option');
    await suggested.filter({ hasText: 'Use the folder path "sent"' }).waitFor();
    // the role comes first and is what Enter takes; the typed text itself is offered last
    assert.match((await suggested.first().textContent()) || '', /^\s*Sent/);
    await folders.press('Enter');
    await button('Remove Sent').waitFor();
    await folders.fill('INBOX');
    await page.getByRole('radio', { name: 'Selected fields' }).check();
    await page
        .getByRole('textbox', { name: /fields/i })
        .last()
        .fill('account\ndata.subject');
    await button('Create webhook route').click();
    await page.waitForURL(/\/admin\/webhooks\/webhook\//);
    const detail = new URL(page.url()).pathname;
    await page.getByText('Event filter', { exact: true }).waitFor();
    await page.getByText('messageNew').first().waitFor();
    await page.getByText('event, account, data.subject').waitFor();
    await page.getByText('Admin interface').waitFor();
    const stored = await instance.api('GET', `/v1/webhookRoutes/webhookRoute/${detail.split('/').pop()}`);
    assert.deepEqual((stored.body as Json).filter.paths, ['\\Sent', 'INBOX']);

    // the edit form has no mode choice either, and opens prefilled
    await page.goto(`${detail}/edit`);
    assert.equal(await page.getByRole('radio', { name: 'Scripts (deprecated)' }).count(), 0);
    assert.equal(await page.getByRole('group', { name: 'Events' }).getByRole('checkbox', { name: 'New email', exact: true }).isChecked(), true);
    await button('Remove Sent').waitFor();
    await button('Remove INBOX').waitFor();
    assert.equal(await page.getByRole('radio', { name: 'Selected fields' }).isChecked(), true);
    await page.goto(detail);
    await deleteFromDetail('/admin/webhooks');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a route a narrowed token created over the API shows on the listing, the route and the token pages', { skip: licensed, timeout: 60000 }, async () => {
    assert.equal((await instance.api('POST', '/v1/settings', { webhookRouteTargetHosts: ['hooks.example.com'] })).status, 200);
    const minted = await instance.api('POST', '/v1/tokens', {
        description: 'conformance route agent',
        scopes: ['api'],
        permissions: { actions: ['read', 'write', 'destructive'], groups: ['webhook', 'webhook-routes'] }
    });
    const agent = (minted.body as Json).token as string;
    const asAgent = (method: string, path: string, body?: unknown) =>
        fetch(`${instance.baseUrl}${path}`, {
            method,
            headers: { Authorization: `Bearer ${agent}`, 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined
        });
    // a narrowed token cannot write scripts, nor target a host off the list
    assert.equal(
        (await asAgent('POST', '/v1/webhookRoutes', { name: 'x', targetUrl: 'https://hooks.example.com/x', content: { fn: 'return true;' } })).status,
        403
    );
    assert.equal(
        (await asAgent('POST', '/v1/webhookRoutes', { name: 'x', targetUrl: 'https://other.example.com/x', filter: { events: ['messageNew'] } })).status,
        403
    );
    const created = await asAgent('POST', '/v1/webhookRoutes', {
        name: 'Conformance Agent Route',
        targetUrl: 'https://hooks.example.com/conformance',
        filter: { events: ['messageNew', 'messageBounce'] }
    });
    assert.equal(created.status, 200);
    const { id } = (await created.json()) as { id: string };
    const tokenId = ((await instance.api('GET', '/v1/tokens')).body as Json).tokens.find((entry: Json) => entry.description === 'conformance route agent').id;

    await page.goto('/admin/webhooks');
    assert.match((await bodyRows().filter({ hasText: 'Conformance Agent Route' }).textContent()) || '', /hooks\.example\.com/);
    await page.goto(`/admin/webhooks/webhook/${id}`);
    await page.getByRole('link', { name: 'conformance route agent' }).waitFor();
    await page.getByText('messageBounce').first().waitFor();
    await page.goto(`/admin/tokens/token/${tokenId}`);
    await page.getByRole('link', { name: 'Conformance Agent Route' }).waitFor();

    assert.equal((await asAgent('DELETE', `/v1/webhookRoutes/webhookRoute/${id}`)).status, 200);
    await instance.api('DELETE', `/v1/tokens/${tokenId}`);
    await instance.api('POST', '/v1/settings', { webhookRouteTargetHosts: [] });
    assert.deepEqual(browser.takeErrors(), []);
});

test('an OAuth2 app: the provider menu, the base scope and tenant switches, the verify dialog, edit and delete', { timeout: 90000 }, async () => {
    await page.goto('/admin/config/oauth');
    await button('Create OAuth2 app').click();
    await page.getByRole('menuitem', { name: 'Gmail service accounts' }).waitFor();
    await page.keyboard.press('Escape');

    // Outlook: the tenant field appears only for a single tenant
    await page.goto('/admin/config/oauth/new?provider=outlook');
    const accountTypes = page.getByRole('combobox', { name: 'Supported account types' });
    const tenant = page.getByRole('textbox', { name: /tenant/i });
    assert.equal(await tenant.isVisible(), false);
    await accountTypes.selectOption('tenant');
    await tenant.waitFor();
    await accountTypes.selectOption('common');
    await tenant.waitFor({ state: 'hidden' });

    // Gmail: the API base scope brings the account type choice in
    await page.goto('/admin/config/oauth/new?provider=gmail');
    await page.getByRole('radio', { name: 'Gmail API' }).check();
    await page.getByRole('radio', { name: 'IMAP and SMTP' }).check();
    await textbox('Application name').fill('Conformance OAuth App');
    await textbox('Client ID').fill('1234567890-conformance.apps.googleusercontent.com');
    await textbox('Client secret').fill('GOCSPX-conformance-dummy');
    await button('Register app').click();
    await page.waitForURL(/\/admin\/config\/oauth\/app\//);
    const appId = new URL(page.url()).pathname.split('/').pop()!;
    await page.getByRole('heading', { name: 'Conformance OAuth App' }).waitFor();
    await page.getByRole('button', { name: /copy/i }).first().click();
    assert.equal(await clipboard(), appId, 'the app id copies');

    await button(/verify/i)
        .first()
        .click();
    const verify = page.getByRole('dialog').filter({ visible: true });
    await dialogOpened(verify);
    await page.waitForFunction(() => {
        const run = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
            b => /run|check|verify/i.test(b.textContent || '') && b.offsetParent
        );
        return !!run && !run.disabled;
    });
    assert.ok((await verify.getByRole('listitem').count()) > 0, 'the checks are listed');
    await page.keyboard.press('Escape');
    await verify.waitFor({ state: 'hidden' });

    await page.goto(`/admin/config/oauth/edit/${appId}`);
    assert.equal(await textbox('Application name').inputValue(), 'Conformance OAuth App');
    assert.equal(await textbox('Client ID').inputValue(), '1234567890-conformance.apps.googleusercontent.com');
    assert.equal(await page.getByRole('radiogroup', { name: 'Base scope' }).count(), 0, 'the base scope is fixed once the app exists');
    await textbox('Application name').fill('Conformance OAuth App Edited');
    await button('Update app').click();
    await page.waitForURL(/\/admin\/config\/oauth\/app\//);
    await page.getByRole('heading', { name: 'Conformance OAuth App Edited' }).waitFor();
    await deleteFromDetail('/admin/config/oauth');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the token listing: ids copy, usage notes unfold, a token is deleted, and the list paginates', { timeout: 90000 }, async () => {
    // more tokens than one page holds, issued from the CLI
    for (let i = 0; i < 24; i++) {
        const issued = await instance.cli(['tokens', 'issue', '--scope', 'api', '--description', `page filler ${String(i).padStart(2, '0')}`]);
        assert.equal(issued.status, 0, issued.stderr);
    }
    const deletable = await instance.cli(['tokens', 'issue', '--scope', 'api', '--description', 'conformance delete-me']);
    assert.equal(deletable.status, 0);

    await page.goto('/admin/tokens');
    await page.getByRole('heading', { name: 'Access Tokens', level: 1 }).waitFor();
    const copyId = bodyRows().first().getByRole('button', { name: 'Copy Token ID' });
    await copyId.click();
    assert.match(await clipboard(), /^[0-9a-f]{64}$/);

    await page.getByText('Usage instructions').click();
    await page.getByText('To collect Prometheus metrics').waitFor();

    const pager = page
        .getByRole('link', { name: '2', exact: true })
        .or(page.getByRole('button', { name: '2', exact: true }))
        .last();
    await pager.click();
    await page.waitForURL(url => url.searchParams.get('page') === '2');
    assert.ok((await bodyRows().count()) > 0);

    await search('/admin/tokens', 'DELETE-ME');
    const row = bodyRows().filter({ hasText: 'conformance delete-me' });
    await rowAction(row, 'Delete');
    const dialog = page.getByRole('dialog').filter({ hasText: 'conformance delete-me' });
    await dialogOpened(dialog);
    await dialog.getByRole('button', { name: /^Delete/ }).click();
    await page.waitForURL(url => url.pathname === '/admin/tokens');
    await page.getByRole('alert').first().waitFor();
    await page.goto('/admin/tokens?query=delete-me');
    assert.equal(await bodyRows().filter({ hasText: 'conformance delete-me' }).count(), 0);
    assert.deepEqual(browser.takeErrors(), []);
});
