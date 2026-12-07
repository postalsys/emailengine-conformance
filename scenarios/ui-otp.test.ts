// One-time passcodes end to end, ported from EmailEngine's pages-otp e2e spec, which used a live Ethereal account.
// ImapKit stands in for it, delivering what the account sends back into its own inbox. A message submitted with the otp
// option goes out with an OTP-Token header and comes back with the otp on its details, unauthenticated, since no
// receiving server EmailEngine trusts wrote its Authentication-Results; the message browser offers the code. An otp the
// header can not carry is refused. Rewritten on roles and accessible names. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { adminLogin, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import crypto from 'node:crypto';
import { waitForAccountState, waitForMessage } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'ui-otp';
const CODE = '600686';
// the message browser needs an admin login, so the instance gets a password
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

let imapkit: ImapKit;
let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'OTP', ...imapkit.account(1) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

test('a submitted otp comes back on the message and the message browser offers it', { skip, timeout: 180000 }, async () => {
    const { email } = imapkit.account(1);
    const subject = `${CODE} is your verification code`;

    // an otp the header can not carry is refused
    const refused = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        to: [{ address: email }],
        subject,
        text: CODE,
        otp: { code: CODE, origin: 'http://example.com' }
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));

    const sent = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        from: { name: 'Example Login', address: email },
        to: [{ address: email }],
        subject,
        text: `Your code is ${CODE}`,
        otp: { code: CODE, origin: 'https://login.example.com/verify' }
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    const delivered = await waitForMessage(instance, ACCOUNT, 'INBOX', message => message.subject === subject, 90000);
    const details = (await instance.api('GET', `/v1/account/${ACCOUNT}/message/${encodeURIComponent(delivered.id)}`)).body as { otp?: unknown };
    assert.deepEqual(details.otp, { code: CODE, origin: 'https://login.example.com', authenticated: false });

    const page = await browser.page();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await adminLogin(page, ADMIN_PASSWORD);
    const openMessage = async () => {
        await page.goto(`/admin/accounts/${ACCOUNT}/browse`, { waitUntil: 'load' });
        await page.getByRole('button', { name: new RegExp(subject) }).click();
        const box = page.getByRole('region', { name: 'Code requested' });
        await box.waitFor({ timeout: 20000 });
        return box;
    };

    // an unverified code is offered without naming the site
    const box = await openMessage();
    assert.equal(((await box.textContent()) || '').replace(/\D/g, ''), CODE);
    assert.match((await box.textContent()) || '', /could not be verified/);
    await box.getByRole('button', { name: 'Copy code' }).click();
    await page.getByText('Code copied to the clipboard').waitFor();
    assert.equal(await page.evaluate('navigator.clipboard.readText()'), CODE);

    // a ?message= link opens that message next to its folder
    await page.goto(`/admin/accounts/${ACCOUNT}/browse?message=${encodeURIComponent(delivered.id)}`, { waitUntil: 'load' });
    await page.getByRole('heading', { name: subject }).waitFor();

    // an authenticated code names the site, and has no warning; no test mailbox can produce a trusted
    // Authentication-Results header, so the details answer is rewritten
    await page.route(`**/v1/account/${ACCOUNT}/message/*?*`, async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.otp.authenticated = true;
        await route.fulfill({ response, json });
    });
    const verified = await openMessage();
    await verified.getByText('login.example.com').waitFor();
    assert.doesNotMatch((await verified.textContent()) || '', /could not be verified/);
    await page.unrouteAll();
    assert.deepEqual(browser.takeErrors(), []);

    // last, since the refused request logs to the console by design: a link naming no message says so and still lists
    // the inbox
    await page.goto(`/admin/accounts/${ACCOUNT}/browse?message=not*an*id`, { waitUntil: 'load' });
    await page.getByText('Message not found').waitFor();
    await page.getByRole('button', { name: new RegExp(subject) }).waitFor();
});
