// The hosted account setup form in a browser, ported from EmailEngine's hosted-form e2e spec, which used a live Ethereal
// account. ImapKit stands in for it. A signed form link from POST /v1/authentication/form is walked the way the user it
// is handed to walks it: the email address and password, then the server settings step corrected by hand, submitted
// without the connection test; the browser lands on the redirect URL with the account id, and the account connects.
// Rewritten on roles and accessible names. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitForAccountState } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'ui-hosted';

let imapkit: ImapKit;
let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    // a form link is built on the Service URL
    assert.equal((await instance.api('POST', '/v1/settings', { serviceUrl: instance.baseUrl })).status, 200);
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

test('an IMAP account is added through the hosted form and connects', { skip, timeout: 120000 }, async () => {
    const { email, imap, smtp } = imapkit.account(1);
    const form = await instance.api('POST', '/v1/authentication/form', {
        account: ACCOUNT,
        name: 'Hosted IMAP',
        email,
        redirectUrl: `${instance.baseUrl}/admin`,
        // the step this walks is the manual server settings, which a minted link skips by default
        skipServerSettings: false
    });
    assert.equal(form.status, 200, JSON.stringify(form.body));

    const page = await browser.page();
    await page.goto((form.body as { url: string }).url);
    assert.equal(await page.getByRole('textbox', { name: 'Email address' }).inputValue(), email);
    await page.getByRole('textbox', { name: 'Password' }).fill(imapkit.user(1).password);
    await page.getByRole('button', { name: 'Continue' }).click();

    // the server settings step: example.com publishes nothing autodiscovery can use, so the user enters them. The IMAP
    // and SMTP sections are not grouped, so their fields are told apart by order (IMAP first)
    await page.getByText('Server settings could not be detected automatically').waitFor();
    for (const [n, server] of [
        [0, imap],
        [1, smtp]
    ] as const) {
        await page.getByRole('textbox', { name: 'Hostname' }).nth(n).fill(server.host);
        await page.getByRole('spinbutton', { name: 'Port' }).nth(n).fill(String(server.port));
        await page.getByRole('checkbox', { name: 'Use TLS' }).nth(n).setChecked(server.secure);
        assert.equal(await page.getByRole('textbox', { name: 'Username' }).nth(n).inputValue(), email);
    }
    // the main button tests the connection first, as a user would submit it
    await page.getByRole('button', { name: 'Save and continue' }).click();

    // the account is created and the browser forwarded to the redirect URL with its id
    await page.waitForURL(url => url.searchParams.get('account') === ACCOUNT, { timeout: 30000 });
    await waitForAccountState(instance, ACCOUNT);
    assert.deepEqual(browser.errors, []);
});
