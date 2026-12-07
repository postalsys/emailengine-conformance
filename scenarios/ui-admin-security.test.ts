// Account security, passkeys and the workers page in a browser, ported from EmailEngine's pages-admin e2e spec and
// rewritten on roles and accessible names. Passkeys are registered the way an operator registers them, through the
// page and Chromium's virtual authenticator (WebAuthn over the DevTools protocol), instead of being written into Redis:
// the security page lists the sign-in methods and opens the sign-out-everywhere, 2FA and single sign-on dialogs; the
// passkey page starts empty, registers a built-in authenticator and a security key, describes each, and removes one;
// a passkey then signs the operator in on its own; registration refuses a sign-in challenge and an unconfirmed
// password; the workers page lists the threads with their event loop delay and opens the snapshot and restart dialogs.
// WebAuthn takes its relying party from the Service URL and refuses an IP address, so the browser and the Service URL
// use localhost. The workers page needs a license; the rest does not.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { CDPSession, Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

let instance: Instance;
let browser: AdminBrowser;
let page: Page;
let origin: string;

before(async () => {
    instance = await startInstance();
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    origin = instance.baseUrl.replace('127.0.0.1', 'localhost');
    browser = await openAdminBrowser(origin);
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
    // the relying party is the Service URL's host
    await page.goto('/admin/config/service');
    await page.getByRole('textbox', { name: 'Service URL' }).fill(origin);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByRole('alert').filter({ hasText: 'Configuration updated' }).first().waitFor();
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

/** A virtual authenticator on the page, answering WebAuthn requests without a person */
async function authenticator(target: Page, transport: 'internal' | 'usb'): Promise<{ cdp: CDPSession; id: string }> {
    const cdp = await target.context().newCDPSession(target);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: { protocol: 'ctap2', transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
    });
    return { cdp, id: authenticatorId };
}

async function registerPasskey(name: string): Promise<void> {
    // the button is wired by the page's script
    await page.waitForLoadState('load');
    await page.getByRole('button', { name: 'Add passkey' }).click();
    const dialog = page.getByRole('dialog', { name: 'Register a new passkey' });
    await dialogOpened(dialog);
    const nameField = dialog.getByRole('textbox', { name: 'Passkey name' });
    assert.notEqual(await nameField.inputValue(), '', 'a name is suggested');
    await nameField.fill(name);
    await dialog.getByRole('textbox', { name: 'Current password' }).fill(ADMIN_PASSWORD);
    await dialog.getByRole('button', { name: 'Register passkey' }).click();
    await page.getByRole('row').filter({ hasText: name }).waitFor({ timeout: 15000 });
}

test('the security page lists the sign-in methods and opens its dialogs', { timeout: 60000 }, async () => {
    await page.goto('/admin/account/security');
    await page.getByRole('heading', { name: 'Account Security', level: 1 }).waitFor();
    await page.getByText('Not configured').first().waitFor();
    await page.getByRole('link', { name: 'Add a passkey' }).waitFor();

    for (const [opener, check] of [
        ['Sign out everywhere', null],
        ['Enable 2FA', 'TOTP QR code']
    ] as const) {
        await page.getByRole('button', { name: opener }).click();
        const dialog = page.getByRole('dialog').filter({ visible: true });
        await dialogOpened(dialog);
        if (check) {
            await dialog.getByRole('img', { name: check }).waitFor();
        }
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
    }

    await page.getByRole('button', { name: 'Setup instructions' }).click();
    const sso = page.getByRole('dialog').filter({ visible: true });
    await dialogOpened(sso);
    const tabs = sso.getByRole('tab');
    assert.ok((await tabs.count()) >= 2, 'OIDC and Okta instructions');
    await tabs.filter({ hasText: /okta/i }).click();
    await sso.getByText(/OKTA_OAUTH2_ISSUER/).waitFor();
    await page.keyboard.press('Escape');
    await sso.waitFor({ state: 'hidden' });

    await page.getByRole('link', { name: 'Change password' }).click();
    await page
        .getByRole('textbox', { name: /^New password/ })
        .first()
        .waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('passkeys: registered through the page, described per authenticator, counted, and one removed', { timeout: 90000 }, async () => {
    await page.goto('/admin/account/security');
    await page.getByRole('link', { name: 'Add a passkey' }).click();
    await page.waitForURL(url => url.pathname === '/admin/account/passkeys');
    await page.getByText('No passkeys registered').waitFor();

    const builtIn = await authenticator(page, 'internal');
    await registerPasskey('Conformance Laptop');
    await builtIn.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: builtIn.id });
    const key = await authenticator(page, 'usb');
    await registerPasskey('Conformance Key');
    await key.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: key.id });

    const row = (name: string) => page.getByRole('row').filter({ hasText: name });
    await page.reload();
    assert.match((await row('Conformance Laptop').textContent()) || '', /Built-in authenticator/);
    assert.match((await row('Conformance Key').textContent()) || '', /Security key/);

    await page.goto('/admin/account/security');
    await page.getByText('2 registered').waitFor();
    await page.getByText('2 passkeys sign in without a password or a code').waitFor();

    await page.goto('/admin/account/passkeys');
    await row('Conformance Laptop')
        .getByRole('button', { name: /actions/i })
        .click();
    await page.getByRole('menuitem', { name: /remove|delete/i }).click();
    const dialog = page.getByRole('dialog').filter({ hasText: 'Conformance Laptop' });
    await dialogOpened(dialog);
    await dialog
        .getByRole('button', { name: /remove|delete/i })
        .last()
        .click();
    await page.getByRole('alert').filter({ hasText: 'Passkey removed' }).first().waitFor();
    assert.equal(await row('Conformance Laptop').count(), 0);
    await row('Conformance Key').waitFor();
    await page.goto('/admin/account/security');
    await page.getByText('1 registered').waitFor();
    await page.getByText('A passkey signs in without a password or a code').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a passkey signs the operator in on its own', { timeout: 60000 }, async () => {
    // a new browser session holding the passkey's authenticator
    await page.goto('/admin/account/passkeys');
    const fresh = await browser.page();
    const virtual = await authenticator(fresh, 'internal');
    // registered from the signed-in page, the credential lives in this authenticator
    const cdpPage = await authenticator(page, 'internal');
    await registerPasskey('Conformance Sign-in');
    const { credentials } = await cdpPage.cdp.send('WebAuthn.getCredentials', { authenticatorId: cdpPage.id });
    assert.equal(credentials.length, 1);
    await virtual.cdp.send('WebAuthn.addCredential', { authenticatorId: virtual.id, credential: credentials[0] });

    await fresh.goto('/admin/login');
    await fresh.getByRole('button', { name: /passkey/i }).click();
    await fresh.waitForURL(url => !url.pathname.startsWith('/admin/login'), { timeout: 15000 });
    await fresh.goto('/admin');
    await fresh.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
    await fresh.close();
    assert.deepEqual(browser.takeErrors(), []);
});

test('registration refuses a sign-in challenge and an unconfirmed password', { timeout: 30000 }, async () => {
    await page.goto('/admin/account/passkeys');
    const result = await page.evaluate(async password => {
        const crumb = (document.querySelector('input[name="crumb"]') as HTMLInputElement | null)?.value;
        const post = (url: string, body: Record<string, unknown>) =>
            fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ crumb, ...body }) }).then(async res => ({
                status: res.status,
                body: await res.json()
            }));
        const credential = { id: 'AAAA', rawId: 'AAAA', type: 'public-key', response: { clientDataJSON: 'AAAA', attestationObject: 'AAAA' } };
        const signIn = await post('/admin/passkey/auth/options', {});
        const borrowed = await post('/admin/account/passkeys/register/verify', { challengeId: signIn.body.challengeId, password, name: 'planted', credential });
        const issued = await post('/admin/account/passkeys/register/options', { password });
        const unconfirmed = await post('/admin/account/passkeys/register/verify', { challengeId: issued.body.challengeId, name: 'planted', credential });
        return { signIn: signIn.status, borrowed, unconfirmed };
    }, ADMIN_PASSWORD);
    assert.equal(result.signIn, 200);
    assert.equal(result.borrowed.status, 400);
    assert.match(result.borrowed.body.error, /Challenge expired or invalid/);
    assert.equal(result.unconfirmed.status, 403);
    assert.match(result.unconfirmed.body.error, /Invalid password/);
    await page.reload();
    assert.equal(await page.getByRole('row').filter({ hasText: 'planted' }).count(), 0, 'nothing was registered');
    assert.deepEqual(
        browser.takeErrors().filter(error => !/status of (400|403)/.test(error)),
        []
    );
});

test(
    'the workers page lists the threads and opens the snapshot and restart dialogs',
    { skip: ciLicenseToken() ? false : 'needs a license for the workers', timeout: 60000 },
    async () => {
        await page.goto('/admin/internals');
        await page.getByRole('heading', { name: /^Workers/, level: 1 }).waitFor();
        const rows = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'Worker actions' }) });
        assert.ok((await rows.count()) > 3);
        for (const cell of await page
            .getByRole('cell')
            .filter({ hasText: /ms$|^-$/ })
            .allTextContents()) {
            assert.match(cell.trim(), /^(\d[\d,.\s]* ms|-)$/);
        }
        const email = rows.filter({ has: page.getByRole('cell', { name: /^#\d+$/ }) }).nth(2);
        for (const [entry, title] of [
            [/snapshot/i, /snapshot/i],
            [/restart/i, /restart/i]
        ] as const) {
            await email.getByRole('button', { name: 'Worker actions' }).click();
            await page.getByRole('menuitem', { name: entry }).click();
            const dialog = page.getByRole('dialog').filter({ hasText: title }).filter({ visible: true });
            await dialogOpened(dialog);
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
        }
        // an email worker's page lists its accounts
        await page.goto('/admin/internals');
        const thread = /#(\d+)/.exec((await email.textContent()) || '')![1];
        await page.goto(`/admin/internals/thread/${thread}`);
        await page
            .getByText(/Total Accounts:|No accounts assigned to this thread/)
            .first()
            .waitFor();
        assert.deepEqual(browser.takeErrors(), []);
    }
);
