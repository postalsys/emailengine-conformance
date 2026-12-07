// IMAP resilience against ImapKit's scripted faults: a refused password is an authentication failure, a temporary
// refusal with [UNAVAILABLE] is a connection error the account recovers from, and a server that drops an idling
// connection is reconnected to without losing new mail. Needs running workers, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 3 });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

const addAccount = async (account: string, n: number, password = imapkit.user(n).password) => {
    const { user } = imapkit.user(n);
    const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: password } });
    const created = await instance.api('POST', '/v1/account', {
        account,
        name: account,
        email: `${user}@example.com`,
        imap: server(imapkit.imapPort),
        smtp: server(imapkit.smtpPort)
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
};

const accountState = async (account: string) => ((await instance.api('GET', `/v1/account/${account}`)).body as { state: string }).state;

test('a refused password is reported as an authentication failure', { skip }, async () => {
    await addAccount('wrongpass', 1, 'not-the-password');
    const failure = await webhooks.waitFor('authenticationError', 'wrongpass');
    assert.ok(failure.data, 'the webhook carries the error');
    assert.equal(await accountState('wrongpass'), 'authenticationError');
    // its retries must not use up the scripted refusal of the next test
    assert.equal((await instance.api('DELETE', '/v1/account/wrongpass')).status, 200);
});

test('a login refused with [UNAVAILABLE] is a connection error the account recovers from', { skip }, async () => {
    await imapkit.rest('POST', '/v1/script/rules', [
        // ImapKit names an AUTHENTICATE command with its mechanism, as it names UID FETCH
        { on: 'command', command: 'AUTHENTICATE PLAIN', times: 1, send: '$TAG NO [UNAVAILABLE] Mailbox store is unavailable\r\n' },
        { on: 'command', command: 'LOGIN', times: 1, send: '$TAG NO [UNAVAILABLE] Mailbox store is unavailable\r\n' }
    ]);
    try {
        await addAccount('unavailable', 2);
        const error = await webhooks.waitFor('connectError', 'unavailable');
        assert.match(JSON.stringify(error.data), /UNAVAILABLE|unavailable/);
        // the next attempt is not refused, and the account connects
        await webhooks.waitFor('accountInitialized', 'unavailable', undefined, 90000);
        assert.deepEqual(
            webhooks.received().filter(hook => hook.account === 'unavailable' && hook.event === 'authenticationError'),
            [],
            'a temporary refusal is not an authentication failure'
        );
    } finally {
        await imapkit.rest('DELETE', '/v1/script/rules');
    }
});

test('a connection dropped while idling is reconnected and new mail is still announced', { skip }, async () => {
    const { user } = imapkit.user(3);
    await addAccount('dropped', 3);
    await webhooks.waitFor('accountInitialized', 'dropped');

    // the idling session of this user is cut once it has been quiet for two seconds
    await imapkit.rest('POST', '/v1/script/rules', { on: 'quiet', command: 'IDLE', user, quietFor: 2000, times: 1, close: true });
    try {
        await new Promise(resolve => setTimeout(resolve, 25000));
        const rules = (await imapkit.rest('GET', '/v1/script/rules')) as { hits: number }[];
        assert.equal(rules[0]?.hits, 1, 'the connection was dropped');

        await imapkit.deliver(user, 'INBOX', 'From: c@example.com\r\nSubject: After the drop\r\n\r\nStill here\r\n');
        await webhooks.waitFor('messageNew', 'dropped', hook => hook.data?.subject === 'After the drop', 90000);
        assert.equal(await accountState('dropped'), 'connected');
    } finally {
        await imapkit.rest('DELETE', '/v1/script/rules');
    }
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
