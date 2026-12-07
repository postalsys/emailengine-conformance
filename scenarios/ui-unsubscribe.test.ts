// List-Unsubscribe end to end through the browser, ported from EmailEngine's unsubscribe e2e spec, which used a live
// Ethereal account. ImapKit stands in for it, delivering what the account sends back into its own inbox. A list message
// (listId with a one-entry mail merge) is sent, its List-Unsubscribe link read from the delivered message, and the hosted
// page then unsubscribes the recipient and subscribes them again through its dialog; the suppression list follows over
// the REST API. Rewritten on roles and accessible names. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitForAccountState, waitForMessage } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'ui-unsub';
const LIST = 'ui-unsub-list';
const RECIPIENT = 'ui-unsub-rcpt@example.com';

let imapkit: ImapKit;
let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'Unsubscribe', ...imapkit.account(1) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const suppressed = async () => {
    const res = await instance.api('GET', `/v1/blocklist/${LIST}`);
    // removing the only entry empties the list, which answers 404
    return res.status === 200 && ((res.body as { addresses?: { recipient: string }[] }).addresses || []).some(entry => entry.recipient === RECIPIENT);
};

test('a list message is unsubscribed from and subscribed to again through the hosted page', { skip, timeout: 120000 }, async () => {
    const subject = 'UI unsubscribe';
    const sent = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        subject,
        html: '<p>List-Unsubscribe in a browser.</p>',
        listId: LIST,
        baseUrl: instance.baseUrl,
        mailMerge: [{ to: { address: RECIPIENT } }]
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    // the link, as the recipient's client reads it from the delivered message
    const delivered = await waitForMessage(instance, ACCOUNT, 'INBOX', message => message.subject === subject, 90000);
    const source = await fetch(`${instance.baseUrl}/v1/account/${ACCOUNT}/message/${encodeURIComponent(delivered.id)}/source`, {
        headers: { Authorization: `Bearer ${instance.token}` }
    });
    const header = /^List-Unsubscribe:\s*<([^>]+)>/im.exec((await source.text()).replace(/\r?\n[ \t]+/g, ''));
    assert.ok(header, 'the delivered message carries List-Unsubscribe');
    const link = new URL(header[1]);
    assert.equal(link.origin, instance.baseUrl);
    assert.equal(link.pathname, '/unsubscribe');

    const page = await browser.page();
    await page.goto(link.toString());
    assert.equal(await page.getByRole('textbox', { name: /email/i }).inputValue(), RECIPIENT);
    await page.getByRole('button', { name: 'Unsubscribe' }).click();
    await page.getByText('You have been unsubscribed.').waitFor({ timeout: 15000 });
    assert.equal(await suppressed(), true, 'the recipient is on the suppression list');

    // subscribing again goes through a dialog
    await page.getByRole('link', { name: /subscribe/i }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    await dialog.getByRole('button', { name: /subscribe/i }).click();
    await page.getByText('Subscription resumed').waitFor({ timeout: 15000 });
    assert.equal(await suppressed(), false, 'the recipient is off the suppression list');
    assert.deepEqual(browser.takeErrors(), []);
});
