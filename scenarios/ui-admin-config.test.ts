// The admin configuration pages in a browser, ported from the configuration tests of EmailEngine's pages-admin e2e spec
// and rewritten on roles and accessible names: every settings form saves and reports it, and a validation error keeps
// what was typed and the menu entry; the network page's proxy switch waits for a URL and its address list can be
// rescanned; the webhook settings group the events by category with a search, replace the list while All events is on
// and gate the test button and its sample choice; the SMTP server and IMAP proxy pages render their client examples for
// the values on the form and reveal and copy their password; the TLS switches stay usable without a Service URL; the AI
// filter's test reports why an email is or is not sent, its accounts are chips, the filter is saved and a folder list
// is offered only while one is stored; the general page explains the language override and cleans the queues; the security page reveals the service secret;
// the branding editors follow the admin theme; the logging and license forms render. Only clearing the Service URL needs
// a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { adminLogin, attributeBecomes, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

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
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

const checkbox = (name: string) => page.getByRole('checkbox', { name, exact: true });
const textbox = (name: string) => page.getByRole('textbox', { name, exact: true });
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const save = () => button('Save changes').click();
const saved = () => page.getByRole('alert').filter({ hasText: 'Configuration updated' }).first();

/** A secret field's Show button reveals it and hides it again, and says which it is doing */
async function revealToggles(field: string, show: string): Promise<void> {
    const input = page.getByRole('textbox', { name: field, exact: true });
    const toggle = button(show);
    assert.equal(await input.getAttribute('type'), 'password');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await toggle.click();
    assert.equal(await input.getAttribute('type'), 'text');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true', 'the toggle reports the secret as shown');
    await toggle.click();
    assert.equal(await input.getAttribute('type'), 'password');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
}

test('every settings form saves and says so, and a value saved is the value shown', { timeout: 90000 }, async () => {
    for (const path of ['webhooks', 'service', 'security', 'email-processing', 'branding', 'logging', 'network', 'smtp', 'imap-proxy', 'ai']) {
        await page.goto(`/admin/config/${path}`);
        await save();
        const flash = saved();
        await flash.waitFor({ timeout: 15000 });
        // the notice can be dismissed, once the page's scripts have run: the notice is painted before them
        await page.waitForLoadState('load');
        await flash.getByRole('button', { name: 'Close' }).click();
        await flash.waitFor({ state: 'detached' });
    }
    await page.goto('/admin/config/logging');
    const lines = page.getByRole('spinbutton', { name: 'Log storage limit (per account)' });
    const original = await lines.inputValue();
    await lines.fill('12345');
    await save();
    await saved().waitFor();
    assert.equal(await lines.inputValue(), '12345');
    await lines.fill(original);
    await save();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a validation error keeps what was typed and the menu entry it belongs to', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/webhooks');
    const size = textbox('Text size limit');
    const original = await size.inputValue();
    await size.fill('not-a-size');
    await save();
    await page.getByRole('alert').filter({ hasText: "Couldn't save settings" }).first().waitFor();
    assert.equal(await size.inputValue(), 'not-a-size');
    assert.equal(
        await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Webhooks', exact: true }).getAttribute('aria-current'),
        'page'
    );
    await size.fill(original);
    await save();
    await saved().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('network: the proxy switch waits for a URL, and the addresses can be rescanned', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/network');
    await page.getByRole('heading', { name: 'Network', level: 1 }).waitFor();
    const proxy = checkbox('Send traffic through this proxy');
    assert.equal(await proxy.isDisabled(), true);
    await textbox('Proxy URL').fill('socks://localhost:1080');
    await textbox('Proxy URL').dispatchEvent('change');
    assert.equal(await proxy.isEnabled(), true);
    const scan = button('Scan for IPs');
    await page.waitForFunction(() => {
        const scanButton = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Scan for IPs'));
        return !!scanButton && !scanButton.disabled;
    });
    await scan.click();
    await page.waitForFunction(() => {
        const scanButton = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Scan for IPs'));
        return !!scanButton && !scanButton.disabled;
    });
    await checkbox('Select all addresses').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('webhook settings: the grouped event list, All events in its place, and the test controls wait for a URL', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/webhooks');
    // the events are grouped by category; the first one is open on an empty form and the others open on request
    const newEmail = checkbox('New email');
    await newEmail.waitFor();
    const group = (name: string) => page.getByRole('button', { name: new RegExp(`^${name} \\d+ of \\d+$`) });
    const counted = async (name: string) =>
        ((await group(name).textContent()) || '')
            .match(/(\d+) of (\d+)/)!
            .slice(1)
            .map(Number);
    assert.equal(await group('Messages').getAttribute('aria-expanded'), 'true');
    assert.equal(await group('Folders').getAttribute('aria-expanded'), 'false');
    assert.equal(await checkbox('New folder').isVisible(), false);
    await group('Folders').click();
    await attributeBecomes(group('Folders'), 'aria-expanded', 'true');
    await checkbox('New folder').waitFor();

    // one event counts in its category and in total, and leaves the category box undecided
    await newEmail.check();
    let [chosen, total] = await counted('Messages');
    assert.equal(chosen, 1);
    assert.ok(total > 1, 'the category holds more events');
    await page.getByText('1 event selected', { exact: true }).waitFor();
    assert.equal(await checkbox('All Messages events').isChecked(), false);
    // the category box chooses all of its events, and clears them again
    await checkbox('All Messages events').check();
    [chosen, total] = await counted('Messages');
    assert.equal(chosen, total);
    assert.equal(await checkbox('Deleted message').isChecked(), true);
    await page.getByText(`${total} events selected`, { exact: true }).waitFor();
    await checkbox('All Messages events').uncheck();
    assert.equal(await newEmail.isChecked(), false);
    await page.getByText('No events selected', { exact: true }).waitFor();

    // the search shows the matches of every category, by label or by API name, and nothing else
    const find = page.getByRole('searchbox', { name: 'Find an event' });
    await find.fill('new folder');
    await newEmail.waitFor({ state: 'hidden' });
    assert.equal(await group('Messages').isVisible(), false, 'a category without a match is left out');
    await checkbox('New folder').waitFor();
    assert.equal(await group('Folders').isVisible(), true);
    await find.fill('messageNew');
    await newEmail.waitFor();
    assert.equal(await checkbox('Deleted message').isVisible(), false, 'only the match is listed');
    assert.equal(await group('Folders').isVisible(), false);
    await find.fill('no such event anywhere');
    await page.getByText('No event matches that.').waitFor();
    await find.fill('');
    await newEmail.waitFor();

    // All events takes the place of the list, and unchecking it brings the list back
    await checkbox('All events').check();
    await newEmail.waitFor({ state: 'hidden' });
    await page.getByText('Every event is sent, including event types added in later versions.').waitFor();
    assert.equal(await find.isVisible(), false);
    await checkbox('All events').uncheck();
    await newEmail.waitFor();
    assert.equal(await newEmail.isEnabled(), true);

    // the test button and what it tests with wait for a URL
    const url = textbox('Webhook URL');
    const test = button('Send test webhook');
    const testWith = page.getByRole('combobox', { name: 'Test with', exact: true });
    await url.fill('');
    await url.dispatchEvent('change');
    assert.equal(await test.isDisabled(), true);
    assert.equal(await testWith.isDisabled(), true);
    await url.fill('https://example.com/conformance-hook');
    await url.dispatchEvent('change');
    assert.equal(await test.isEnabled(), true);
    assert.equal(await testWith.isEnabled(), true);
    // a connection test by default, or a sample of a real event
    assert.equal(await testWith.locator('option:checked').textContent(), 'a connection test');
    const offered = await testWith.locator('option').allTextContents();
    assert.ok(offered.includes('messageNew - New email'), `sample events are offered: ${offered.join(', ')}`);
    await testWith.selectOption({ label: 'messageNew - New email' });
    assert.equal(await testWith.locator('option:checked').textContent(), 'messageNew - New email');
    assert.deepEqual(browser.takeErrors(), []);
});

test('SMTP server: the client examples follow the form, and the password reveals and copies', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/smtp');
    await page.getByRole('heading', { name: /^SMTP server/, level: 1 }).waitFor();
    await page.getByText('Integration examples').click();
    const tab = (name: string) => page.getByRole('tablist', { name: 'Integration examples' }).getByRole('tab', { name, exact: true });
    const nodemailer = page.getByRole('tabpanel').filter({ visible: true });
    assert.match((await nodemailer.textContent()) || '', /createTransport/);
    assert.equal(await tab('Node.js (Nodemailer)').getAttribute('aria-selected'), 'true');
    await tab('PHP (PHPMailer)').click();
    assert.equal(await tab('PHP (PHPMailer)').getAttribute('aria-selected'), 'true');
    const port = page.getByRole('spinbutton', { name: 'Port' });
    await port.fill('3535');
    await port.dispatchEvent('change');
    await page.getByRole('tabpanel').filter({ visible: true }).getByText(/3535/).first().waitFor();

    const show = button('Show password');
    assert.equal(await show.isDisabled(), true, 'nothing to reveal yet');
    await textbox('Global password').fill('conformance-secret');
    await revealToggles('Global password', 'Show password');
    await page.getByRole('button', { name: 'Copy to clipboard' }).first().click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'conformance-secret');
    // the listen address offers the machine's addresses
    assert.ok((await page.getByRole('combobox', { name: 'Listen address' }).getAttribute('list'))?.length, 'a list of addresses');
    assert.deepEqual(browser.takeErrors(), []);
});

test('IMAP proxy: the client examples render, and the password reveals', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/imap-proxy');
    await page.getByText('Client configuration examples').click();
    await page
        .getByText(/new Imap/)
        .first()
        .waitFor();
    await textbox('Global password').fill('conformance-secret');
    await revealToggles('Global password', 'Show password');
    assert.deepEqual(browser.takeErrors(), []);
});

test(
    'the TLS switches stay usable without a Service URL, and point at the certificates page',
    { skip: ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) to clear the Service URL', timeout: 60000 },
    async () => {
        // the switch configures the listener, not the certificate, so a missing Service URL does not lock it
        assert.equal((await instance.api('POST', '/v1/settings', { serviceUrl: '' })).status, 200);
        try {
            for (const path of ['/admin/config/smtp', '/admin/config/imap-proxy']) {
                await page.goto(path);
                assert.equal(await checkbox('Accept TLS connections').isEnabled(), true, path);
                await page.locator('main a[href="/admin/config/tls"]').first().waitFor();
            }
        } finally {
            assert.equal((await instance.api('POST', '/v1/settings', { serviceUrl: instance.baseUrl })).status, 200);
        }
        assert.deepEqual(browser.takeErrors(), []);
    }
);

test('AI: the filter test says why an email is or is not sent, and the filter is saved', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/ai');
    const accounts = page.getByRole('combobox', { name: 'Accounts', exact: true });
    const folders = page.getByRole('combobox', { name: 'Folders', exact: true });
    const condition = page.getByRole('group', { name: 'Condition 1' });
    // only Inbox emails are ever sent, so a filter without a stored folder list offers none
    await accounts.waitFor();
    assert.equal(await folders.count(), 0);
    assert.equal(await textbox('Folders').count(), 0);

    // a filter starts with no condition rows, which the page says lets every email through
    await page.getByText('No conditions: every email that passes the filters above is sent.').waitFor();
    assert.equal(await condition.count(), 0);
    await button('Add condition').click();
    await condition.getByRole('combobox', { name: 'Field' }).fill('data.from.address');
    await condition.getByRole('combobox', { name: 'Test' }).selectOption('endsWith');
    await condition.getByRole('textbox', { name: 'Values (one per line, any of them matches)' }).fill('@nowhere.invalid');
    await page.getByText('Test the filter with a sample email').click();
    await button('Run test').click();
    await page.getByText('Not sent: condition 1 does not hold').waitFor();
    await condition.getByRole('combobox', { name: 'Test' }).selectOption('exists');
    await button('Run test').click();
    await page.getByText('Sent. This email goes to the AI provider.').waitFor();

    // accounts are chips: an id nobody suggested is offered as typed, and Enter takes it
    await accounts.fill('conformance-ai-account');
    await page.getByRole('listbox').filter({ visible: true }).getByRole('option', { name: 'Use the account id "conformance-ai-account"' }).waitFor();
    await accounts.press('Enter');
    await button('Remove conformance-ai-account').waitFor();
    assert.equal(await accounts.inputValue(), '');
    // text left in the box is taken on save, as a typed line would be
    await accounts.fill('conformance-ai-typed');

    await save();
    await saved().waitFor();
    await page.waitForLoadState('load');
    await button('Remove conformance-ai-account').waitFor();
    await button('Remove conformance-ai-typed').waitFor();
    assert.equal(await page.getByRole('group', { name: 'Condition 1' }).getByRole('combobox', { name: 'Field' }).inputValue(), 'data.from.address');
    assert.equal(await page.getByRole('group', { name: 'Condition 1' }).getByRole('combobox', { name: 'Test' }).inputValue(), 'exists');
    assert.equal(await folders.count(), 0);

    // a chip goes with its own button, or with Backspace in the empty box
    await button('Remove conformance-ai-account').click();
    await button('Remove conformance-ai-account').waitFor({ state: 'detached' });
    await accounts.press('Backspace');
    await button('Remove conformance-ai-typed').waitFor({ state: 'detached' });
    await page.getByRole('group', { name: 'Condition 1' }).getByRole('button', { name: 'Remove condition' }).click();
    await save();
    await saved().waitFor();
    await page.waitForLoadState('load');
    assert.equal(await button(/^Remove conformance-ai-/).count(), 0);
    // the last condition row can be removed, and a filter saved without one shows none
    assert.equal(await page.getByRole('group', { name: 'Condition 1' }).count(), 0);
    assert.deepEqual(browser.takeErrors(), []);
});

test('AI: a stored folder list is shown as chips, and removing it removes the field', { timeout: 60000 }, async () => {
    const stored = await instance.api('POST', '/v1/settings', { openAiPreProcessingFilter: { paths: ['\\Sent', 'Clients/Acme'] } });
    assert.equal(stored.status, 200, JSON.stringify(stored.body));
    await page.goto('/admin/config/ai');
    const folders = page.getByRole('combobox', { name: 'Folders', exact: true });
    await folders.waitFor();
    // a folder by role is named, a path is shown as typed
    await button('Remove Sent').waitFor();
    await button('Remove Clients/Acme').waitFor();
    // the roles are suggested, and what is chosen already is left out
    await folders.fill('');
    await folders.focus();
    const suggested = page.getByRole('listbox').filter({ visible: true }).getByRole('option');
    await suggested.filter({ hasText: 'Inbox' }).waitFor();
    assert.equal(await suggested.filter({ hasText: 'Sent' }).count(), 0);
    await suggested.filter({ hasText: 'Inbox' }).click();
    await button('Remove Inbox').waitFor();
    await save();
    await saved().waitFor();
    await page.waitForLoadState('load');
    const kept = await instance.api('GET', '/v1/settings?openAiPreProcessingFilter=true');
    assert.deepEqual((kept.body as { openAiPreProcessingFilter: { paths: string[] } }).openAiPreProcessingFilter.paths, ['\\Sent', 'Clients/Acme', '\\Inbox']);

    for (const chip of ['Remove Sent', 'Remove Clients/Acme', 'Remove Inbox']) {
        await button(chip).click();
        await button(chip).waitFor({ state: 'detached' });
    }
    await save();
    await saved().waitFor();
    await page.waitForLoadState('load');
    await page.getByRole('combobox', { name: 'Accounts', exact: true }).waitFor();
    assert.equal(await folders.count(), 0, 'no folder list is offered once none is stored');
    const cleared = await instance.api('GET', '/v1/settings?openAiPreProcessingFilter=true');
    assert.equal((cleared.body as { openAiPreProcessingFilter: unknown }).openAiPreProcessingFilter, null);
    assert.deepEqual(browser.takeErrors(), []);
});

test('general: the language override is explained, the timezones are current, and the queues can be cleaned', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/service');
    await page.getByText('How to override').click();
    await page
        .getByRole('group')
        .filter({ hasText: 'How to override' })
        .getByRole('alert')
        .or(page.getByText(/language/i).filter({ visible: true }))
        .first()
        .waitFor();
    const timezone = page.getByRole('combobox', { name: 'Timezone' });
    assert.equal(await timezone.locator('option[value="Europe/Kyiv"]').textContent(), 'Europe/Kyiv (GMT+02:00)');
    assert.equal(await timezone.locator('option[value="Europe/Kiev"]').count(), 0, 'the old name is gone');
    await button('Clear completed jobs').click();
    await page.getByText('Cleanup request sent').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('security: the service secret reveals, and encryption is fixed by the environment', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/security');
    await checkbox('Require API authentication').waitFor();
    // set only by the environment, so shown as a status rather than as a checkbox
    await page.getByText('Data encryption', { exact: true }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: 'Data encryption' }).count(), 0);
    await revealToggles('Service secret', 'Show secret');
    assert.deepEqual(browser.takeErrors(), []);
});

test('email processing, logging and license forms render', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/email-processing');
    await page.getByRole('radiogroup', { name: 'Indexing method' }).waitFor();
    assert.match(await page.getByRole('spinbutton', { name: 'Gmail export batch size' }).inputValue(), /^\d+$/);
    assert.match(await page.getByRole('spinbutton', { name: 'Outlook export batch size' }).inputValue(), /^\d+$/);
    await page.goto('/admin/config/logging');
    await page.getByRole('spinbutton', { name: 'Log storage limit (per account)' }).waitFor();
    await page.goto('/admin/config/license');
    // with a license installed the form for another one is folded away
    if (!(await button('Upload license file').isVisible())) {
        await page.getByText('Add license key').click();
    }
    await button('Upload license file').waitFor();
    await textbox('Or paste license key here').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('branding: the editors are named for their fields and follow the admin theme', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/branding');
    await textbox('Brand name').waitFor();
    for (const editor of ['Header template', 'Head content']) {
        await page.getByRole('textbox', { name: editor }).waitFor();
        await button(`Copy ${editor} to clipboard`).waitFor();
    }
    const dark = () => page.evaluate(() => Array.from(document.querySelectorAll('.code-editor')).map(el => el.classList.contains('ace_dark')));
    const theme = async () => (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'dark';
    const startedDark = await theme();
    await page.waitForFunction(
        isDark => Array.from(document.querySelectorAll('.code-editor')).every(el => el.classList.contains('ace_dark') === isDark),
        startedDark
    );
    await page.getByRole('navigation', { name: 'Top bar' }).getByRole('button', { name: 'Toggle theme' }).click();
    await page.waitForFunction(
        isDark => Array.from(document.querySelectorAll('.code-editor')).every(el => el.classList.contains('ace_dark') === isDark),
        !startedDark
    );
    assert.deepEqual(await dark(), [!startedDark, !startedDark]);
    await page.getByRole('navigation', { name: 'Top bar' }).getByRole('button', { name: 'Toggle theme' }).click();
    assert.deepEqual(browser.takeErrors(), []);
});
