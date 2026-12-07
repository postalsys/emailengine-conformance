// Sending through SMTP against ImapKit: a message submitted over the API is queued, delivered to the SMTP server of
// the account with messageSent, and arrives in the account's INBOX on the server (ImapKit delivers to the account that
// logged in), where the build announces it as messageNew. Needs running workers, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the submit and IMAP workers';
const ACCOUNT = 'send1';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;
let user: string;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 2 });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    const credentials = imapkit.user(1);
    user = credentials.user;
    const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: credentials.password } });
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Sender',
        email: `${user}@example.com`,
        imap: server(imapkit.imapPort),
        smtp: server(imapkit.smtpPort)
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('a submitted message is queued, sent over SMTP and reaches the server', { skip }, async () => {
    const submitted = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        from: { name: 'Sender', address: `${user}@example.com` },
        to: [{ name: 'Receiver', address: 'receiver@example.com' }],
        subject: 'Conformance submit',
        text: 'Sent by the conformance suite'
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const { queueId, messageId } = submitted.body as { queueId: string; messageId: string };
    assert.ok(queueId, 'the submission is queued');
    assert.match(messageId, /^<.+@.+>$/);

    const sent = await webhooks.waitFor('messageSent', ACCOUNT, hook => hook.data?.messageId === messageId);
    assert.equal(sent.data?.queueId, queueId);
    assert.match(String(sent.data?.response), /^250 /);

    // ImapKit delivered it to the INBOX of the account that logged in, where the build finds it as new mail
    const arrived = await webhooks.waitFor('messageNew', ACCOUNT, hook => hook.data?.messageId === messageId);
    assert.equal(arrived.data?.subject, 'Conformance submit');
    assert.deepEqual(
        (arrived.data?.to as { address: string }[]).map(entry => entry.address),
        ['receiver@example.com']
    );
});

test('the outbox is empty once the message is sent', { skip }, async () => {
    const outbox = await instance.api('GET', '/v1/outbox');
    assert.equal(outbox.status, 200);
    assert.deepEqual((outbox.body as { messages: unknown[] }).messages, []);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
