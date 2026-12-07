// An account switched off after authentication failures, ported from EmailEngine's auth-failure-park integration test.
// The original parked the account by calling EmailEngine's internal writer with aged counters; here the park is real:
// ImapKit refuses the password, EENGINE_MAX_IMAP_AUTH_FAILURE_TIME is five seconds, and the account is switched off
// after failing that long. Then every surface has to agree about it: the API reports authFailureDisabledAt (also in
// the listing), refuses a reconnect, the admin page explains it and offers Resume syncing instead of Reconnect, the
// admin reconnect route refuses too, and resuming (once the password works) lifts it. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers';

const ACCOUNT = 'auth-park';
const WRONG_PASSWORD = 'not-the-password';

let imapkit: ImapKit;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1 });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, EENGINE_MAX_IMAP_AUTH_FAILURE_TIME: '5s' } });
    const { user } = imapkit.user(1);
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Parked',
        email: `${user}@example.com`,
        imap: { host: imapkit.host, port: imapkit.imapPort, secure: false, auth: { user, pass: WRONG_PASSWORD } }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const accountData = async () =>
    (await instance.api('GET', `/v1/account/${ACCOUNT}`)).body as { authFailureDisabledAt: string | null; imap: { disabled?: boolean }; state: string };

const reconnectButtonOf = (html: string) => (/<button[^>]*id="request-reconnect"[^>]*>/.exec(html) || [])[0];

/** The admin page of the account, with the crumb and the cookie its forms need */
async function adminPage() {
    const res = await fetch(`${instance.baseUrl}/admin/accounts/${ACCOUNT}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const crumb = /name="crumb"[^>]*value="([^"]+)"/.exec(html)?.[1];
    assert.ok(crumb, 'the page carries a crumb');
    const cookie = res.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ');
    const post = async (action: string) => {
        const answer = await fetch(`${instance.baseUrl}/admin/accounts/${ACCOUNT}/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ crumb })
        });
        assert.equal(answer.status, 200);
        return (await answer.json()) as { success: boolean; error?: string };
    };
    return { html, post };
}

test('an account whose password keeps failing is switched off, and every surface says so', { skip, timeout: 180000 }, async () => {
    const deadline = Date.now() + 120000;
    while (!(await accountData()).authFailureDisabledAt) {
        assert.ok(Date.now() < deadline, 'the account was switched off within 120 s');
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    const parked = await accountData();
    assert.ok(!Number.isNaN(Date.parse(parked.authFailureDisabledAt as string)), 'a timestamp');
    assert.equal(parked.imap.disabled, true);

    const listed = (await instance.api('GET', `/v1/accounts?query=${ACCOUNT}`)).body as { accounts: { account: string; authFailureDisabledAt?: string }[] };
    assert.ok(listed.accounts.find(entry => entry.account === ACCOUNT)?.authFailureDisabledAt, 'the listing carries it');

    const reconnect = await instance.api('PUT', `/v1/account/${ACCOUNT}/reconnect`, { reconnect: true });
    assert.equal((reconnect.body as { reconnect: boolean }).reconnect, false, 'no reconnect is claimed');

    const page = await adminPage();
    assert.match(page.html, /Syncing was switched off/);
    assert.match(page.html, /id="request-resume"/);
    assert.match(reconnectButtonOf(page.html) || '', /\bdisabled\b/, 'Reconnect is rendered disabled');
    const refused = await page.post('reconnect');
    assert.equal(refused.success, false, 'the reconnect route refuses too');
    assert.match(refused.error || '', /Resume syncing/);
});

test('resuming lifts the switch, once, and Reconnect is offered again', { skip, timeout: 120000 }, async () => {
    // the server takes the password EmailEngine holds from now on, so the resumed account connects
    await imapkit.rest('PUT', `/v1/users/${imapkit.user(1).user}`, { password: WRONG_PASSWORD });

    const page = await adminPage();
    const resumed = await page.post('resume');
    assert.equal(resumed.success, true, JSON.stringify(resumed));
    const data = await accountData();
    assert.equal(data.authFailureDisabledAt, null);
    assert.equal(data.imap.disabled, false);

    assert.equal((await page.post('resume')).success, false, 'nothing left to resume');

    const after = await adminPage();
    assert.doesNotMatch(after.html, /Syncing was switched off/);
    assert.doesNotMatch(reconnectButtonOf(after.html) || '', /\bdisabled\b/);

    const deadline = Date.now() + 60000;
    while ((await accountData()).state !== 'connected') {
        assert.ok(Date.now() < deadline, 'the resumed account connects');
        await new Promise(resolve => setTimeout(resolve, 500));
    }
});
