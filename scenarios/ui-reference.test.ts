// The server-rendered API reference (/admin/reference) in a browser, ported from EmailEngine's reference e2e spec and
// rewritten on roles and accessible names where the page offers them. An operation, a property and a Try it panel are
// addressed by their deep-link anchors (the operation id, `<operation>.body.<path>`, `try-<operation>`), which are a
// published part of the page. Covered: every group page renders, the sidebar column and its phone disclosure, the
// filter (by path and by field, from the keyboard), schema trees and their filter, response and code sample tabs,
// deep links, the scroll marker, property examples and usage notes, the access token page (set, mint, countdown, clear),
// the missing-token banner, Try it (copy as curl, body validation, the confirmation of an irreversible request, the
// JSON editor). Only a Try it request that has to come back 200 needs a license; the rest runs on an unlicensed build.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Locator, Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { adminLogin, attributeBecomes, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitUntil } from '../src/fixtures/poll.ts';

const licensed = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN): a Try it request has to succeed';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
// a GET with no required parameters, so Try it can send a real request without inventing an account id
const TRY_IT_TAG = 'stats';
const TRY_IT_OPERATION = 'getV1Stats';

let instance: Instance;
let browser: AdminBrowser;
let page: Page;

before(async () => {
    instance = await startInstance();
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

/** A signed-in page of its own per test: the reference keeps its token in sessionStorage, which a test must not inherit */
async function freshPage(): Promise<Page> {
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
    return page;
}

const nav = () => page.getByRole('complementary', { name: 'Section navigation' });
const filter = () => nav().getByRole('searchbox', { name: 'Filter endpoints' });
const tokenStatus = () => nav().getByRole('link', { name: /^Access token/ });
const tokenState = async () => ((await tokenStatus().textContent()) || '').replace(/^\s*Access token\s*/, '').trim();
const op = (id: string) => page.locator(`[id="${id}"]`);
const tryPanel = (id: string) => page.locator(`[id="try-${id}"]`);
// a standing notice, so a polite status rather than an alert
const banner = () => page.getByRole('status').filter({ hasText: 'No access token is set' });
const groupRow = (name: string) => nav().getByRole('link', { name: new RegExp(`^${name} \\d+$`) });
// the endpoint hits the filter shows, in the list that replaces the groups while it has input
const hits = () =>
    nav()
        .getByRole('link')
        .filter({ hasText: /\/v1\// });

async function openTryIt(id: string): Promise<Locator> {
    const panel = tryPanel(id);
    await panel.locator('summary').first().click();
    await panel.getByRole('button', { name: 'Send request' }).waitFor();
    return panel;
}

async function mintTemporary(): Promise<void> {
    await page.goto('/admin/reference/token');
    await page.getByRole('button', { name: 'Create temporary token' }).click();
    await waitUntil(async () => /min left/.test(await tokenState()), 'a minted token', 20000);
}

async function setToken(token: string): Promise<void> {
    await page.goto('/admin/reference/token');
    await page.getByRole('textbox', { name: 'Paste an access token' }).fill(token);
    await page.getByRole('button', { name: 'Set token' }).click();
    await waitUntil(async () => (await tokenState()) === 'Active', 'the token set', 10000);
}

/** Sends the Try it request of an operation and waits for the status line of its answer */
async function sendAndRead(id: string): Promise<string> {
    const panel = await openTryIt(id);
    await panel.getByRole('button', { name: 'Send request' }).click();
    const code = panel.locator('.ee-ref-try-code');
    await code.waitFor({ timeout: 20000 });
    return (await code.textContent()) || '';
}

test('the landing page lists every endpoint group and documents the spec', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference');
    await page.getByRole('heading', { name: 'API Reference', exact: true, level: 1 }).waitFor();
    await page.getByText('Base URL').first().waitFor();
    await page.getByRole('main').getByRole('link', { name: '/swagger.json' }).waitFor();
    assert.ok((await page.getByRole('heading', { name: 'Endpoint groups' }).count()) === 1);
    assert.ok((await nav().getByRole('link', { name: / \d+$/ }).count()) > 10, 'the sidebar lists the groups');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the main menu entry points at the reference and is marked on every reference page', { timeout: 30000 }, async () => {
    await freshPage();
    for (const url of ['/admin/reference', '/admin/reference/message']) {
        await page.goto(url);
        const entry = page.getByRole('complementary', { name: 'Sidebar' }).getByRole('link', { name: 'API Reference' });
        assert.equal(await entry.getAttribute('href'), '/admin/reference');
        assert.match((await entry.getAttribute('class')) || '', /menu-active/, `marked on ${url}`);
    }
});

test('the group navigation is a second column flush against the sidebar, stuck under the topbar', { timeout: 30000 }, async () => {
    await freshPage();
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.goto('/admin/reference/message');
    const box = async (locator: Locator) => (await locator.boundingBox())!;
    const sidebar = await box(page.getByRole('complementary', { name: 'Sidebar' }));
    const topbar = await box(page.getByRole('banner'));
    const column = await box(nav());
    assert.ok(Math.abs(column.x - (sidebar.x + sidebar.width)) <= 1, 'flush against the sidebar');
    assert.ok(Math.abs(column.y - (topbar.y + topbar.height)) <= 1, 'directly below the topbar');
    await page.evaluate(() => window.scrollTo(0, 1500));
    await page.waitForTimeout(200);
    assert.ok(Math.abs((await box(nav())).y - (topbar.y + topbar.height)) <= 1, 'it stays while the page scrolls');
});

test('on a phone the group navigation is a disclosure that never strands the wide column', { timeout: 60000 }, async () => {
    await freshPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/admin/reference/message');
    const toggle = nav().getByRole('button', { name: 'Endpoints' });
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await filter().isVisible(), false);
    assert.ok((await nav().boundingBox())!.height < 100, 'one row');
    // nothing on the page scrolls sideways
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 390);

    await toggle.click();
    await filter().waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    const panelHeight = async () => (await nav().boundingBox())!.height;
    assert.ok((await panelHeight()) <= 844 + 100, 'at most the screen');
    await filter().fill('a');
    assert.ok((await panelHeight()) <= 844 + 100, 'and still with a long hit list');
    await filter().fill('');
    // Escape puts it away
    await page.keyboard.press('Escape');
    await filter().waitFor({ state: 'hidden' });
    await toggle.click();

    // a group row opens its endpoints in place, one group at a time
    const opsOf = (slug: string) => page.locator(`[id="ref-ops-${slug}"]`);
    await groupRow('Account').click();
    await opsOf('account').waitFor();
    assert.equal(await groupRow('Account').getAttribute('aria-expanded'), 'true');
    assert.match(page.url(), /\/admin\/reference\/message$/);
    assert.equal(await opsOf('message').isVisible(), false);
    await groupRow('Mailbox').click();
    await opsOf('mailbox').waitFor();
    assert.equal(await opsOf('account').isVisible(), false);
    await groupRow('Mailbox').click();
    await opsOf('mailbox').waitFor({ state: 'hidden' });
    // an in-page jump closes the menu
    await groupRow('Message').click();
    await opsOf('message').getByRole('link').first().click();
    await filter().waitFor({ state: 'hidden' });
    // the filter hotkey opens the panel on its way to the field
    await page.keyboard.press('/');
    await filter().waitFor();
    assert.equal(await filter().evaluate(el => el === document.activeElement), true);

    // collapse the current group, open another, then widen: the column shows the page's group, and only it
    await groupRow('Message').click();
    await groupRow('Account').click();
    await opsOf('account').waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await toggle.waitFor({ state: 'hidden' });
    await opsOf('message').waitFor();
    assert.equal(await opsOf('account').isVisible(), false);
    // the rows' state follows the resize a frame later than the column, so wait for it rather than read it once
    await attributeBecomes(groupRow('Message'), 'aria-expanded', 'true');
    await attributeBecomes(groupRow('Account'), 'aria-expanded', 'false');
    // where the column is always shown a group row is a plain link again
    await groupRow('Account').click();
    await page.waitForURL(/\/admin\/reference\/account$/);
    assert.deepEqual(browser.takeErrors(), []);
});

test('every endpoint group page renders its operations', { timeout: 120000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference');
    const slugs = await nav()
        .getByRole('link', { name: / \d+$/ })
        .evaluateAll(links => links.map(link => (link.getAttribute('href') || '').split('/').pop() || ''));
    assert.ok(slugs.length > 10);
    for (const slug of slugs) {
        const response = await page.goto(`/admin/reference/${slug}`);
        assert.equal(response?.status(), 200, `GET /admin/reference/${slug}`);
        // the model produced content: operations, each with its response tabs
        assert.ok((await page.getByRole('link', { name: /^Link to this operation: / }).count()) > 0, `operations on ${slug}`);
        await page.getByRole('tablist', { name: 'Response status codes' }).first().waitFor();
    }
    assert.deepEqual(browser.takeErrors(), []);
});

test('operation markup carries no duplicate element ids, and an unknown group is a 404', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/message');
    const duplicates = await page.evaluate(() => {
        const counts = new Map<string, number>();
        for (const el of Array.from(document.querySelectorAll('[id]'))) {
            counts.set(el.id, (counts.get(el.id) || 0) + 1);
        }
        return Array.from(counts.entries())
            .filter(([, count]) => count > 1)
            .map(([id, count]) => `${id} x${count}`);
    });
    assert.deepEqual(duplicates, []);
    assert.equal((await page.goto('/admin/reference/not-a-real-group'))?.status(), 404);
    // the browser reports the 404 it was just shown
    browser.takeErrors();
});

test('an operation renders its parameters, schema tree and an open example above it', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/message');
    const operation = op('getV1AccountAccountMessageMessage');
    await operation.getByText('/v1/account/{account}/message/{message}').first().waitFor();
    await operation.getByText('GET', { exact: true }).first().waitFor();
    await operation.getByRole('heading', { name: 'Path parameters' }).waitFor();
    // the joi constraints swagger-ui never displayed
    assert.match((await page.locator('[id="getV1AccountAccountMessageMessage.param.account"]').textContent()) || '', /max 256 chars/);
    const tree = page.locator('[id="getV1AccountAccountMessageMessage-resp-200-schema"]');
    assert.ok((await tree.getByRole('listitem').count()) > 10, 'the response schema tree');
    // the example orients the reader, so it is open on arrival and sits above the tree
    const panel = operation.getByRole('tabpanel', { name: '200' });
    const example = panel.locator('details').filter({ hasText: 'Example response' }).first();
    const code = example.locator('pre');
    await code.waitFor();
    assert.ok((await code.boundingBox())!.y < (await tree.boundingBox())!.y);
    await example.locator('summary').click();
    await code.waitFor({ state: 'hidden' });
    assert.deepEqual(browser.takeErrors(), []);
});

test('a large response schema can be filtered and expanded in place', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/account');
    const panel = op('getV1AccountAccount').getByRole('tabpanel', { name: '200' });
    const tree = page.locator('[id="getV1AccountAccount-resp-200-schema"]');
    const shown = () => tree.getByRole('listitem').filter({ visible: true }).count();
    const initial = await shown();
    assert.ok(initial > 10 && initial < 60, `collapsed to its top level: ${initial}`);
    const fieldFilter = panel.getByRole('searchbox', { name: 'Filter response fields' });
    await fieldFilter.fill('expires');
    await panel.getByRole('status').filter({ hasText: /match/ }).waitFor();
    const filtered = await shown();
    assert.ok(filtered > 0 && filtered < initial);
    await fieldFilter.fill('');
    await waitUntil(async () => (await shown()) === initial, 'clearing restores the tree', 5000);
    await panel.getByRole('button', { name: 'Expand all' }).click();
    assert.ok((await shown()) > initial);
    await panel.getByRole('button', { name: 'Collapse all' }).click();
    assert.ok((await shown()) <= initial);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a flag parameter list renders as chips rather than a row each', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/settings');
    const operation = op('getV1Settings');
    await operation.getByText('Set any of these to').waitFor();
    await operation.getByRole('heading', { name: 'Query parameters' }).waitFor();
    await operation.getByText('webhooksEnabled', { exact: true }).first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('response and code sample tabs switch panels, and samples are highlighted', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/message');
    const operation = op('getV1AccountAccountMessageMessage');
    const responses = operation.getByRole('tablist', { name: 'Response status codes' });
    await operation.getByRole('tabpanel', { name: '200' }).waitFor();
    await responses.getByRole('tab', { name: '404' }).click();
    await operation.getByRole('tabpanel', { name: '404' }).waitFor();
    assert.equal(await operation.getByRole('tabpanel', { name: '200' }).count(), 0);

    const samples = operation.getByRole('tablist', { name: 'Code sample languages' });
    const curl = (await operation.getByRole('tabpanel', { name: 'curl' }).textContent()) || '';
    assert.match(curl, /curl -X GET/);
    assert.match(curl, /Authorization: Bearer \$EMAILENGINE_TOKEN/);
    await samples.getByRole('tab', { name: 'Python' }).click();
    const python = operation.getByRole('tabpanel', { name: 'Python' });
    await python
        .getByText(/import requests/)
        .first()
        .waitFor();
    // highlighting is deferred until a block is visible
    await python.locator('.hljs-keyword').first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('the sidebar filter narrows the endpoint list by path or by field, and restores it', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference');
    const groups = groupRow('Account');
    await filter().fill('blocklist');
    await groups.waitFor({ state: 'hidden' });
    assert.ok((await hits().filter({ visible: true }).count()) > 0);
    assert.equal(await nav().getByText('No matching endpoints').isVisible(), false);
    // all terms must match
    await filter().fill('definitelynotanendpoint');
    await nav().getByText('No matching endpoints').waitFor();
    assert.equal(await hits().filter({ visible: true }).count(), 0);
    // "mailMerge" is in no path or summary, only a request body property
    await filter().fill('mailmerge');
    await waitUntil(async () => (await hits().filter({ visible: true }).count()) === 1, 'one hit', 5000);
    assert.match((await hits().filter({ visible: true }).textContent()) || '', /\/v1\/account\/\{account\}\/submit/);
    // the count is announced
    await nav().getByRole('status').filter({ hasText: '1 endpoint' }).waitFor();
    await filter().fill('');
    await groups.waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('the filter can be driven from the keyboard alone', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference');
    // nothing focused, as after a click on empty page; a click on the page's centre could land on a control
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('/');
    const focused = (locator: Locator) => locator.evaluate(el => el === document.activeElement);
    await page.waitForFunction(el => el === document.activeElement, await filter().elementHandle(), { timeout: 5000 });
    assert.equal(await focused(filter()), true, '"/" focuses the field');
    assert.equal(await filter().inputValue(), '', 'and is not typed into it');
    await page.keyboard.type('blocklist');
    await groupRow('Account').waitFor({ state: 'hidden' });
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(hits().filter({ visible: true }).first()), true, 'Down enters the results');
    await page.keyboard.press('ArrowUp');
    assert.equal(await focused(filter()), true, 'Up from the first result returns');
    await page.keyboard.press('Escape');
    await groupRow('Account').waitFor();
    assert.equal(await filter().inputValue(), '', 'Escape clears');
    await page.keyboard.type('blocklist');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/admin\/reference\/blocklists#/);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a deep link lands on the operation, and the sidebar marks the operation being read', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/message#putV1AccountAccountMessageMessage');
    const top = (await op('putV1AccountAccountMessageMessage').boundingBox())!.y;
    assert.ok(top < 300 && top > -50, `landed at ${top}`);

    await page.goto('/admin/reference/account');
    const marked = nav().locator('a[aria-current]');
    await waitUntil(
        async () => (await marked.count()) === 1 && (await marked.textContent())?.trim() === 'Get account info',
        'the first operation marked',
        5000
    );
    const [markedColor, plainColor] = await Promise.all([
        marked.evaluate(el => getComputedStyle(el).color),
        nav()
            .getByRole('link', { name: 'Get OAuth2 access token' })
            .evaluate(el => getComputedStyle(el).color)
    ]);
    assert.notEqual(markedColor, plainColor, 'the marker is visible, not only an attribute');
    await op('getV1AccountAccountOauthtoken').scrollIntoViewIfNeeded();
    await page.mouse.wheel(0, 1);
    const entry = nav().getByRole('link', { name: 'Get OAuth2 access token' });
    await waitUntil(async () => (await entry.getAttribute('aria-current')) === 'location', 'the marker follows', 5000);
    assert.equal(await marked.count(), 1);
    await page.evaluate(() => window.scrollTo(0, 0));
    await waitUntil(async () => (await marked.textContent())?.trim() === 'Get account info', 'and comes back', 5000);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a property deep link opens the groups it is buried in, and its anchor moves the highlight', { timeout: 30000 }, async () => {
    await freshPage();
    const anchor = 'postV1Account.body.imap.tls.rejectUnauthorized';
    await page.goto(`/admin/reference/account#${anchor}`);
    const property = page.locator(`[id="${anchor}"]`);
    await property.waitFor();
    assert.match((await property.textContent()) || '', /rejectUnauthorized/);
    const top = (await property.boundingBox())!.y;
    assert.ok(top < 300 && top > -50, `landed at ${top}`);
    await page.locator('[id="postV1Account.body.imap.tls.minVersion"]').getByRole('link', { name: 'Link to the minVersion property' }).click();
    await page.waitForURL(/#postV1Account\.body\.imap\.tls\.minVersion$/);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the chosen code sample language sticks across operations, reloads and group pages', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/blocklists');
    const python = page.getByRole('tablist', { name: 'Code sample languages' }).first().getByRole('tab', { name: 'Python' });
    await python.click();
    assert.equal(await python.getAttribute('aria-selected'), 'true');
    await page.reload();
    const selected = await page.getByRole('tablist', { name: 'Code sample languages' }).getByRole('tab', { selected: true }).allTextContents();
    assert.ok(selected.length > 1 && selected.every(label => label.trim() === 'Python'), JSON.stringify(selected));
    await page.goto(`/admin/reference/${TRY_IT_TAG}`);
    assert.equal(await op(TRY_IT_OPERATION).getByRole('tab', { name: 'Python' }).getAttribute('aria-selected'), 'true');
    assert.deepEqual(browser.takeErrors(), []);
});

test('copy as curl serializes the filled-in Try it form, with the token placeholder', { timeout: 30000 }, async () => {
    await freshPage();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/admin/reference/message');
    const panel = await openTryIt('getV1AccountAccountMessages');
    await panel.getByRole('textbox', { name: 'account', exact: true }).fill('conformance-account');
    await panel.getByRole('textbox', { name: 'path', exact: true }).fill('INBOX');
    await panel.getByRole('button', { name: 'Copy as curl' }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /curl -X GET/);
    assert.match(copied, /\/v1\/account\/conformance-account\/messages/);
    assert.match(copied, /path=INBOX/);
    assert.match(copied, /Authorization: Bearer \$EMAILENGINE_TOKEN/, 'the placeholder, never the token held');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a pasted token is set once, reused across group pages, and cleared everywhere', { skip: licensed, timeout: 60000 }, async () => {
    await freshPage();
    await setToken(instance.token);
    await page.goto(`/admin/reference/${TRY_IT_TAG}`);
    assert.equal(await page.getByRole('textbox', { name: 'Paste an access token' }).count(), 0, 'the control lives on its own page');
    assert.equal(await tokenState(), 'Active');
    assert.match(await sendAndRead(TRY_IT_OPERATION), /200/);
    await page.goto('/admin/reference/token');
    await page.getByRole('button', { name: 'Clear' }).click();
    await page.goto(`/admin/reference/${TRY_IT_TAG}`);
    assert.equal(await tokenState(), 'Not set');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a minted temporary token lasts an hour, works, and is dropped once expired', { skip: licensed, timeout: 60000 }, async () => {
    await freshPage();
    await mintTemporary();
    await page.getByText('Temporary token minted').waitFor();
    const stored = await page.evaluate(() => JSON.parse(window.sessionStorage.getItem('eeRefToken') || 'null'));
    assert.match(stored.token, /^[0-9a-f]{64}$/);
    const left = stored.expires - Date.now();
    assert.ok(left > 59 * 60 * 1000 && left <= 60 * 60 * 1000, `${left} ms left`);
    await page.goto(`/admin/reference/${TRY_IT_TAG}`);
    assert.match(await sendAndRead(TRY_IT_OPERATION), /200/);
    await page.evaluate(() => {
        const entry = JSON.parse(window.sessionStorage.getItem('eeRefToken') || '{}');
        entry.expires = Date.now() - 1000;
        window.sessionStorage.setItem('eeRefToken', JSON.stringify(entry));
    });
    await page.reload();
    assert.equal(await tokenState(), 'Not set');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the minted-token countdown runs down on the open page', { timeout: 60000 }, async () => {
    await freshPage();
    await page.clock.install();
    await mintTemporary();
    const minutes = Number(/\d+/.exec(await tokenState())![0]);
    await page.clock.fastForward('10:00');
    await waitUntil(async () => (await tokenState()) === `${minutes - 10} min left`, 'ten minutes off', 5000);
    await page.clock.fastForward('01:00:00');
    await waitUntil(async () => (await tokenState()) === 'Not set', 'expired on the open page', 5000);
    assert.equal(await page.getByRole('button', { name: 'Clear' }).isVisible(), false);
    assert.equal(await page.evaluate(() => window.sessionStorage.getItem('eeRefToken')), null);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the sidebar links back to the overview, and its token status always leads to the token page', { timeout: 60000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/message');
    await nav().getByRole('link', { name: 'Overview' }).click();
    await page.waitForURL(/\/admin\/reference$/);
    for (const url of ['/admin/reference/message', '/admin/reference']) {
        await page.goto(url);
        assert.equal(await tokenStatus().getAttribute('href'), '/admin/reference/token');
    }
    await mintTemporary();
    await page.goto('/admin/reference/message');
    await tokenStatus().click();
    await page.waitForURL(/\/admin\/reference\/token$/);
    await page.getByRole('heading', { name: 'Access token', level: 1 }).waitFor();
    // and Clear is offered only while a token is held
    const clear = page.getByRole('button', { name: 'Clear' });
    await clear.click();
    await clear.waitFor({ state: 'hidden' });
    assert.equal(await tokenState(), 'Not set');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the missing-token banner shows on every reference page, stays below the topbar and mints in place', { timeout: 60000 }, async () => {
    await freshPage();
    for (const url of ['/admin/reference', '/admin/reference/message']) {
        await page.goto(url);
        await banner().waitFor();
    }
    await page
        .getByRole('link', { name: /^Link to this operation: / })
        .last()
        .scrollIntoViewIfNeeded();
    assert.ok(await banner().isVisible());
    const inView = async () => {
        const box = (await banner().boundingBox())!;
        return box.y >= 0 && box.y < 844;
    };
    assert.ok(await inView(), 'it stays put while the operations scroll under it');

    // a deep link still lands clear of the band
    const ids = await page
        .getByRole('link', { name: /^Link to this operation: / })
        .evaluateAll(links => links.map(link => (link.getAttribute('href') || '').slice(1)));
    const id = ids[Math.floor(ids.length / 2)];
    await page.goto(`/admin/reference/message#${id}`);
    await page.waitForTimeout(300);
    const landing = await page.evaluate(elId => {
        // the sticky band around the alert, which is what the operations scroll under
        const alert = document.getElementById('ref-token-alert')!;
        return {
            bannerBottom: alert.getBoundingClientRect().bottom,
            operationTop: document.getElementById(elId)!.getBoundingClientRect().top,
            inset: parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)
        };
    }, id);
    const gap = landing.operationTop - landing.bannerBottom;
    assert.ok(gap >= 0 && gap <= 64, `landed ${gap}px below the banner`);

    await banner().getByRole('button', { name: 'Mint temporary token' }).click();
    await banner().waitFor({ state: 'hidden', timeout: 20000 });
    assert.match(await tokenState(), /min left/);
    const cleared = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    assert.ok(cleared < landing.inset, 'the inset goes with it');
    await page.goto('/admin/reference/submit');
    assert.equal(await banner().count(), 0, 'gone while a token is held');
    await page.goto('/admin/reference/token');
    assert.equal(await banner().count(), 0, 'never on the token page');
});

test('Try it sends a real request and renders the response', { skip: licensed, timeout: 60000 }, async () => {
    await freshPage();
    await setToken(instance.token);
    await page.goto(`/admin/reference/${TRY_IT_TAG}`);
    assert.match(await sendAndRead(TRY_IT_OPERATION), /200/);
    await tryPanel(TRY_IT_OPERATION).getByText('"version"').first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('Try it refuses an invalid request body without sending it', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/blocklists');
    const panel = await openTryIt('postV1BlocklistListid');
    await panel.locator('.code-editor').waitFor();
    await page.evaluate(() =>
        (window as unknown as { ace: { edit(el: Element): { setValue(value: string, cursor: number): void } } }).ace
            .edit(document.querySelector('[id="try-postV1BlocklistListid"] .code-editor')!)
            .setValue('{ not json', 1)
    );
    await panel.getByRole('button', { name: 'Send request' }).click();
    await panel.getByText(/not valid JSON/).waitFor();
    assert.equal(await panel.locator('.ee-ref-try-result').isVisible(), false, 'nothing was sent');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a property row states the value it expects, and a field with a catch carries a note', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/submit');
    const row = (path: string) => page.locator(`[id="postV1AccountAccountSubmit.body.${path}"]`);
    const ownText = (path: string) => row(path).evaluate(el => el.firstElementChild?.parentElement?.querySelector('p')?.textContent || '');
    assert.match(await ownText('subject'), /"What a wonderful message"/);
    // previewText is in no curated payload, the case this exists for
    assert.match(await ownText('previewText'), /"Welcome to our newsletter!"/);
    // a long value is cut and keeps the whole of it in its title
    const raw = row('raw').locator('[title*="TUlNRS1WZXJzaW9uOiAxLjAN"]').first();
    assert.match((await raw.textContent()) || '', /\.\.\./);
    // a size-sized character limit is stated as a size
    assert.match((await row('text').textContent()) || '', /max 5 MB/);
    assert.doesNotMatch((await op('postV1AccountAccountSubmit').textContent()) || '', /trimmed/);

    // the guidance is one closed line until someone wants it
    const usage = row('raw').locator('details').filter({ hasText: 'When to use this' }).first();
    const note = usage.getByText(/already built the MIME message yourself/);
    assert.equal(await note.isVisible(), false);
    await usage.locator('summary').click();
    await note.waitFor();
    assert.match((await row('raw').textContent()) || '', /A Base64-encoded email message in RFC 822 format/);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the request body example offers every field, and Try it can load it', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/submit');
    const operation = op('postV1AccountAccountSubmit');
    const examples = operation.getByRole('tablist', { name: 'Request body examples' });
    const typical = (await operation.getByRole('tabpanel', { name: 'Typical' }).textContent()) || '';
    assert.match(typical, /"subject"/);
    assert.doesNotMatch(typical, /"previewText"/);
    await examples.getByRole('tab', { name: 'Every field' }).click();
    const every = (await operation.getByRole('tabpanel', { name: 'Every field' }).textContent()) || '';
    assert.match(every, /"previewText"/);
    assert.match(every, /"dsn"/);

    const panel = await openTryIt('postV1AccountAccountSubmit');
    const body = panel.locator('[data-body]');
    const before = await body.inputValue();
    await panel.getByRole('button', { name: /every field/i }).click();
    const after = await body.inputValue();
    assert.ok(after.length > before.length);
    assert.match(after, /"previewText"/);
    JSON.parse(after);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the Try it warning appears only where running the request has a consequence', { timeout: 30000 }, async () => {
    await freshPage();
    await page.goto('/admin/reference/stats');
    const read = await openTryIt('getV1Stats');
    assert.equal(await read.getByRole('alert').count(), 0, 'a read says nothing');
    await page.goto('/admin/reference/account');
    const remove = await openTryIt('deleteV1AccountAccount');
    assert.match((await remove.getByRole('alert').textContent()) || '', /cannot be undone/);
    const update = await openTryIt('putV1AccountAccount');
    assert.equal(await update.getByRole('alert').count(), 0, 'an ordinary write gets no box');
    await update.getByText('Runs against live data on this instance.').waitFor();
    await page.goto('/admin/reference/submit');
    const send = await openTryIt('postV1AccountAccountSubmit');
    assert.match((await send.getByRole('alert').textContent()) || '', /sends real email/);
    assert.deepEqual(browser.takeErrors(), []);
});

test('an irreversible request is confirmed before it runs, naming the resolved request', { timeout: 60000 }, async () => {
    await freshPage();
    const sent: string[] = [];
    page.on('request', request => {
        if (request.method() === 'DELETE' && request.url().includes('/v1/account/')) {
            sent.push(request.url());
        }
    });
    await page.goto('/admin/reference/account');
    const panel = await openTryIt('deleteV1AccountAccount');
    const confirm = page.getByRole('dialog', { name: 'Run this request?' }).filter({ hasText: 'DELETE /v1/account/user123' });
    await panel.getByRole('button', { name: 'Send request' }).click();
    await dialogOpened(confirm);
    assert.equal(sent.length, 0);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await confirm.waitFor({ state: 'hidden' });
    assert.equal(sent.length, 0, 'Cancel sends nothing');
    await panel.getByRole('button', { name: 'Send request' }).click();
    await dialogOpened(confirm);
    await confirm.getByRole('button', { name: 'Run it' }).click();
    await confirm.waitFor({ state: 'hidden' });
    await panel.locator('.ee-ref-try-result').waitFor();
    assert.equal(sent.length, 1, 'confirming runs it once');

    // a bulk operation shows the body that decides how much it deletes, and Send waits for the answer
    await page.goto('/admin/reference/multi-message-actions');
    const bulkPanel = await openTryIt('putV1AccountAccountMessagesDelete');
    await bulkPanel.getByRole('button', { name: 'Send request' }).click();
    const bulk = page.getByRole('dialog', { name: 'Run this request?' }).filter({ hasText: 'PUT /v1/account/user123/messages/delete' });
    await dialogOpened(bulk);
    assert.match((await bulk.textContent()) || '', /"search"/);
    assert.equal(await bulkPanel.getByRole('button', { name: 'Send request' }).isDisabled(), true);
    await bulk.getByRole('button', { name: 'Cancel' }).click();
    await bulk.waitFor({ state: 'hidden' });
    assert.equal(await bulkPanel.getByRole('button', { name: 'Send request' }).isEnabled(), true);

    // submitting a stored draft mails people who appear nowhere in the panel, so it is confirmed too
    await page.goto('/admin/reference/submit');
    const draftPanel = await openTryIt('postV1AccountAccountMessageMessageSubmit');
    await draftPanel.getByRole('button', { name: 'Send request' }).click();
    const draft = page.getByRole('dialog', { name: 'Run this request?' }).filter({ hasText: '/message/' });
    await dialogOpened(draft);
    await draft.getByRole('button', { name: 'Cancel' }).click();
    await draft.waitFor({ state: 'hidden' });

    // nothing that only reads carries a dialog
    await page.goto('/admin/reference/stats');
    assert.equal(await page.getByRole('dialog', { name: 'Run this request?', includeHidden: true }).count(), 0);
    // the request ran without a token, so its refusal is expected
    assert.deepEqual(
        browser.takeErrors().filter(error => !/401|403|Unauthorized|LicenseRequired/.test(error)),
        []
    );
});

test('the request body becomes a JSON editor only when asked for, completing the operation own fields', { timeout: 60000 }, async () => {
    await freshPage();
    const aceRequests: string[] = [];
    page.on('request', request => {
        if (request.url().includes('/static/js/ace/')) {
            aceRequests.push(request.url());
        }
    });
    await page.goto('/admin/reference/account');
    await tryPanel('postV1Account').waitFor();
    assert.equal(aceRequests.length, 0, 'no editor for a reader who never opens Try it');
    const panel = await openTryIt('postV1Account');
    const editor = panel.locator('.code-editor');
    await editor.waitFor();
    assert.ok(aceRequests.some(url => url.endsWith('/ace.js')));
    assert.ok(
        aceRequests.some(url => url.endsWith('/css/ace.css')),
        'its stylesheet too, which strict-CSP ACE does not inject'
    );
    await waitUntil(
        async () =>
            (await editor
                .locator('.ace_gutter')
                .first()
                .evaluate(el => getComputedStyle(el).backgroundColor)) !== 'rgba(0, 0, 0, 0)',
        'a styled editor',
        5000
    );
    const textarea = panel.locator('[data-body]');
    assert.equal(await textarea.isVisible(), false);

    const completions = await page.evaluate(async () => {
        type Ace = {
            edit(el: Element): {
                setValue(value: string, cursor: number): void;
                session: unknown;
                completers?: {
                    getCompletions(
                        e: unknown,
                        s: unknown,
                        p: unknown,
                        prefix: string,
                        cb: (err: unknown, list: { caption: string; value: string }[]) => void
                    ): void;
                }[];
            };
        };
        const instance = (window as unknown as { ace: Ace }).ace.edit(document.querySelector('[id="try-postV1Account"] .code-editor')!);
        instance.setValue('{"account":"edited-in-ace"}', 1);
        if ((instance.completers || []).length !== 1) {
            return null;
        }
        return new Promise<{ caption: string; value: string }[]>(resolve =>
            instance.completers![0].getCompletions(instance, instance.session, { row: 0, column: 0 }, '', (_err, list) =>
                resolve((list || []).map(item => ({ caption: item.caption, value: item.value })))
            )
        );
    });
    assert.equal(await textarea.inputValue(), '{"account":"edited-in-ace"}', 'the textarea follows the editor');
    assert.ok(completions, 'the operation completer is the only one');
    const has = (caption: string, value: string) => completions!.some(entry => entry.caption === caption && entry.value === value);
    assert.ok(has('account', '"account": "example"'));
    assert.ok(has('host', '"host": "imap.gmail.com"'), 'nested fields too');
    assert.ok(has('imapIndexer', 'imapIndexer') && has('copy', 'copy'), 'a field without an example completes to its key');
    for (const entry of completions!.filter(item => item.value !== item.caption)) {
        assert.doesNotThrow(() => JSON.parse(`{${entry.value}}`), `insertable: ${entry.value}`);
    }
    assert.deepEqual(browser.takeErrors(), []);
});
