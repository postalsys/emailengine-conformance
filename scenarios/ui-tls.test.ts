// The TLS certificates page (/admin/config/tls) and its upload subpage in a browser, ported from EmailEngine's pages-tls
// e2e spec and rewritten on roles and accessible names: the page leads with the listeners, each choosing its default
// certificate; a hostname is added as a row and removed from its menu, a duplicate or a bad name is answered, and a
// name Let's Encrypt cannot validate says so; a reachability check reports why validation would fail; an uploaded
// certificate is listed, replaceable and removable, and one whose key does not match is refused; the self-signed fallback
// is generated on request and its fingerprint shown; a listener can be told which certificate to present; the
// certificate source is saved from its own card. Nothing here orders a certificate. No license needed.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';

import type { Locator, Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const fixture = (name: string) => fs.readFileSync(new URL(`../fixtures/tls/${name}`, import.meta.url), 'utf-8');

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

const openTls = () => page.goto('/admin/config/tls', { waitUntil: 'load' });
const backOnTls = () => page.waitForURL(url => url.pathname === '/admin/config/tls');
const tableAfter = (heading: string) => page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: heading, exact: true }) });
const hostnameRow = (hostname: string) =>
    tableAfter('Hostname')
        .getByRole('row')
        .filter({ has: page.getByRole('cell', { name: new RegExp(`^${hostname.replace(/\./g, '\\.')}\\b`) }) });
// a certificate's first cell is its title, followed by its subject or fingerprint
const certificateRow = (title: string) =>
    tableAfter('Covers')
        .getByRole('row')
        .filter({ has: page.getByRole('cell', { name: new RegExp(`^${title}`) }) });
const notice = (text: string | RegExp) => page.getByRole('alert').filter({ hasText: text }).first();

async function rowAction(row: Locator, action: string | RegExp): Promise<void> {
    await row.getByRole('button', { name: 'Certificate actions' }).click();
    await page.getByRole('menuitem', { name: action }).click();
}

async function confirmIn(dialogText: string | RegExp): Promise<void> {
    const dialog = page.getByRole('dialog').filter({ hasText: dialogText });
    await dialogOpened(dialog);
    await dialog
        .getByRole('button')
        .filter({ hasNotText: /^(Close|Cancel)$/ })
        .last()
        .click();
}

async function addHostname(hostname: string): Promise<void> {
    await page.getByRole('textbox', { name: 'Hostname to add' }).fill(hostname);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await backOnTls();
}

async function removeHostname(hostname: string): Promise<void> {
    await rowAction(hostnameRow(hostname), 'Remove hostname');
    await confirmIn(hostname);
    await backOnTls();
    await hostnameRow(hostname).waitFor({ state: 'detached' });
}

test('the page leads with the listeners, each with its default certificate, and the Service URL row', { timeout: 60000 }, async () => {
    await openTls();
    await page.getByRole('heading', { name: /^TLS certificates/, level: 1 }).waitFor();
    // nothing on this instance serves TLS, so the header says so instead of painting the page red
    assert.match((await page.getByRole('heading', { level: 1 }).textContent()) || '', /TLS off/);
    for (const listener of ['Admin UI and API', 'SMTP server', 'IMAP proxy']) {
        const select = page.getByRole('combobox', { name: `Default certificate for ${listener}` });
        assert.equal(await select.inputValue(), 'auto', `${listener} presents the automatic choice`);
        assert.match((await select.locator('option:checked').textContent()) || '', /^Automatic: /);
    }
    // each disabled listener points at where it is switched on
    const listeners = tableAfter('Serving now');
    await listeners.getByRole('link', { name: 'SMTP server', exact: true }).waitFor();
    await listeners.getByRole('link', { name: 'IMAP proxy', exact: true }).waitFor();
    // the Service URL's own name is a row, and its menu offers no removal
    const service = hostnameRow('127.0.0.1');
    assert.match((await service.textContent()) || '', /Service URL/);
    await service.getByRole('button', { name: 'Certificate actions' }).click();
    assert.equal(await page.getByRole('menuitem', { name: 'Remove hostname' }).count(), 0);
    await page.keyboard.press('Escape');
    // three named ways to get a certificate, Let's Encrypt the default
    assert.equal(await page.getByRole('radio', { name: "Let's Encrypt", exact: true }).isChecked(), true);
    await page.getByRole('radio', { name: 'Uploaded certificate', exact: true }).waitFor();
    await page.getByRole('radio', { name: 'Self-signed', exact: true }).waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a hostname is added as a row, a duplicate and a bad name are answered, and it is removed from its menu', { timeout: 60000 }, async () => {
    const hostname = `smtp-${crypto.randomBytes(4).toString('hex')}.example.com`;
    await openTls();
    await addHostname(hostname);
    // a public name nobody has ordered for yet is neutral, and the one useful action is offered
    const row = hostnameRow(hostname);
    await row.getByText('Not requested', { exact: true }).waitFor();
    await row.getByRole('button', { name: 'Request', exact: true }).waitFor();

    await addHostname(hostname.toUpperCase());
    await notice('already listed').waitFor();
    assert.equal(await hostnameRow(hostname).count(), 1, 'not duplicated');

    await addHostname('not a hostname');
    await notice('Not a valid hostname').waitFor();

    await removeHostname(hostname);
    assert.deepEqual(browser.takeErrors(), []);
});

test("a name Let's Encrypt cannot validate says so instead of offering to try", { timeout: 60000 }, async () => {
    await openTls();
    await addHostname('mail.internal');
    const row = hostnameRow('mail.internal');
    await row.getByText(/cannot validate/).waitFor();
    await row.getByText('Self-signed', { exact: true }).waitFor();
    assert.equal(await row.getByRole('button', { name: 'Request', exact: true }).count(), 0, 'no request offered');
    await removeHostname('mail.internal');
    assert.deepEqual(browser.takeErrors(), []);
});

test("a reachability check reports why Let's Encrypt could not validate a name", { timeout: 90000 }, async () => {
    const hostname = `unreachable-${crypto.randomBytes(4).toString('hex')}.example.com`;
    await openTls();
    await addHostname(hostname);
    await rowAction(hostnameRow(hostname), /reachability/i);
    // reported by name, at once, on the line under the row, instead of minutes later as an ACME error
    await tableAfter('Hostname')
        .getByRole('row', { name: /Could not reach|port 80|resolve/i })
        .filter({ hasText: hostname })
        .waitFor({ timeout: 45000 });
    await removeHostname(hostname);
    assert.deepEqual(browser.takeErrors(), []);
});

test('an uploaded certificate is installed on its own page, listed, replaceable and removable', { timeout: 60000 }, async () => {
    await openTls();
    await page.getByRole('link', { name: 'Upload a certificate' }).click();
    await page.getByRole('heading', { name: 'Upload a certificate', level: 1 }).waitFor();
    await page.getByRole('textbox', { name: 'Certificate', exact: true }).fill(fixture('upload.crt'));
    await page.getByRole('textbox', { name: 'Private key', exact: true }).fill(fixture('upload.key'));
    await page.getByRole('button', { name: 'Install certificate' }).click();
    await backOnTls();
    await notice('upload.example.com').waitFor();
    const uploaded = certificateRow('Uploaded certificate');
    await uploaded.getByText('upload.example.com').first().waitFor();
    await page.getByRole('link', { name: /Replace/ }).waitFor();

    // opening the upload page again says what would be replaced
    await page.goto('/admin/config/tls/upload');
    await page.getByText('Installing another one replaces it').waitFor();
    await page.getByRole('button', { name: 'Replace certificate' }).waitFor();

    await openTls();
    await rowAction(certificateRow('Uploaded certificate'), /Remove/);
    await confirmIn(/uploaded/i);
    await backOnTls();
    await notice('Removed the uploaded certificate').waitFor();
    assert.equal(await certificateRow('Uploaded certificate').count(), 0);
    await page.getByRole('link', { name: 'Upload a certificate' }).waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a certificate whose key does not match it is refused, back on the upload form', { timeout: 60000 }, async () => {
    await page.goto('/admin/config/tls/upload');
    await page.getByRole('textbox', { name: 'Certificate', exact: true }).fill(fixture('upload.crt'));
    await page.getByRole('textbox', { name: 'Private key', exact: true }).fill(fixture('other.key'));
    await page.getByRole('button', { name: 'Install certificate' }).click();
    // refused now rather than discovered at the next restart, on the form, so the one wrong field can be fixed
    await page.waitForURL(url => url.pathname === '/admin/config/tls/upload');
    await notice('does not belong to this certificate').waitFor();
    await openTls();
    assert.equal(await certificateRow('Uploaded certificate').count(), 0);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the self-signed fallback is generated on request, and its fingerprint is shown', { timeout: 60000 }, async () => {
    await openTls();
    // looking at the page generates nothing; generating is an explicit, confirmed action
    const fallback = certificateRow('Self-signed fallback');
    await fallback.getByText('generated on first use').waitFor();
    await rowAction(fallback, /Generate/);
    await confirmIn(/self-signed/i);
    await backOnTls();
    await page
        .getByText(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
        .first()
        .waitFor();
    await certificateRow('Self-signed fallback').getByRole('button', { name: 'Certificate actions' }).click();
    await page.getByRole('menuitem', { name: /Regenerate/ }).waitFor();
    await page.keyboard.press('Escape');

    // the details of a row served by the fallback carry the same fingerprint
    await rowAction(hostnameRow('127.0.0.1'), 'Details');
    const details = page.getByRole('dialog').filter({ hasText: 'SHA-256 fingerprint' });
    await dialogOpened(details);
    await details.getByText('Self-signed').first().waitFor();
    await page.keyboard.press('Escape');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a listener can be told which certificate to present', { timeout: 60000 }, async () => {
    await openTls();
    const smtp = page.getByRole('combobox', { name: 'Default certificate for SMTP server' });
    const usedBy = () =>
        certificateRow('Self-signed fallback')
            .getByText(/^SMTP server/)
            .textContent();
    const save = () => page.getByRole('button', { name: 'Save changes' }).first().click();

    await smtp.selectOption('self-signed');
    await save();
    await backOnTls();
    await notice('Updated which certificate each listener presents').waitFor();
    assert.equal(await smtp.inputValue(), 'self-signed');
    assert.equal((await usedBy())?.trim(), 'SMTP server', 'chosen, so no qualifier');

    await save();
    await backOnTls();
    await notice('No changes to save').waitFor();

    await smtp.selectOption('auto');
    await save();
    await backOnTls();
    assert.equal(await smtp.inputValue(), 'auto');
    assert.equal((await usedBy())?.trim(), 'SMTP server (automatic)', 'decided rather than chosen');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the certificate source is saved from its own card', { timeout: 60000 }, async () => {
    await openTls();
    const saveSource = () => page.getByRole('button', { name: 'Save changes' }).last().click();
    await page.getByRole('radio', { name: 'Self-signed', exact: true }).check();
    await saveSource();
    await backOnTls();
    assert.equal(await page.getByRole('radio', { name: 'Self-signed', exact: true }).isChecked(), true);
    // in self-signed mode no name can be requested
    await addHostname('selfsigned.example.com');
    assert.equal(await hostnameRow('selfsigned.example.com').getByRole('button', { name: 'Request', exact: true }).count(), 0);
    await removeHostname('selfsigned.example.com');

    await page.getByRole('radio', { name: "Let's Encrypt", exact: true }).check();
    await saveSource();
    await backOnTls();
    assert.equal(await page.getByRole('radio', { name: "Let's Encrypt", exact: true }).isChecked(), true);
    assert.deepEqual(browser.takeErrors(), []);
});
